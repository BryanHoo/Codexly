use super::*;
use axum::extract::{Path, Query};
use codexly_service::{
    acp_link::Route,
    acp_process::ProcessGuard,
    acp_transport::{self, MAX_FRAME, Transport},
};
use std::{collections::HashMap, process::Stdio, time::Duration};
use tokio::{
    io::BufReader,
    process::Command,
    sync::mpsc,
    task::{JoinHandle, JoinSet},
    time::Instant,
};

struct Running {
    transport: Arc<Transport>,
    worker: JoinHandle<()>,
}
#[derive(Default)]
pub struct Host {
    running: Mutex<Option<Running>>,
    closing: tokio_util::sync::CancellationToken,
}

impl Host {
    pub async fn close(&self) {
        // IPC 仍持锁并可能转发请求。先禁止新宿主启动，再停止读写让旧宿主收到 EOF。
        self.closing.cancel();
        let running = self.running.lock().await.take();
        if let Some(Running { transport, worker }) = running {
            transport.close("Web server stopping");
            if let Err(err) = worker.await {
                eprintln!("ACP host worker failed: {err}");
            }
        }
    }
}

// stdout 只按序投影事件和响应。反向目录操作交给独立任务，不能让 SQLite 或 stdin 阻塞读取。
async fn read_host(
    stdout: tokio::process::ChildStdout,
    transport: Arc<Transport>,
    catalog: mpsc::Sender<acp_transport::Routed>,
    state: Arc<Backend>,
) {
    let mut reader = BufReader::new(stdout);
    let mut frame = Vec::new();
    let result: Result<(), &'static str> = async {
        loop {
            let mut msg = acp_transport::read_frame(&mut reader, &mut frame, MAX_FRAME).await?;
            if transport.link.dispatch(&mut msg) || observe(&state, &mut msg).await {
                continue;
            }
            if msg["catalogId"].is_u64() {
                catalog
                    .try_send(acp_transport::reserve_frame(msg, frame.len(), &transport)?)
                    .map_err(|_| "ACP host inbound catalog queue unavailable")?;
            } else {
                transport.respond(msg);
            }
        }
    }
    .await;
    if let Err(reason) = result {
        transport.fail(reason);
    }
}

// 快照和事件在同一读取循环投影。快照只能确认之前的事件，不能越过下一条增量。
async fn observe(state: &Backend, msg: &mut Value) -> bool {
    if msg["event"].is_object()
        && let Some(project) = msg["projectId"].as_str().map(str::to_owned)
    {
        let event = msg["event"].take();
        if event["type"] == "provider.error" && event["payload"]["willRetry"] != true {
            state.diagnostics.record(json!({"event":"agent_provider_error","projectId":project,"provider":event["provider"].as_str(),"taskId":event["taskId"].as_str(),"turnId":event["turnId"].as_str(),"errorCode":event["payload"]["code"].as_str()})).await;
        }
        if (event["type"] == "turn.completed"
            || codexly_service::task_activity::async_questions::is_question(&event))
            && let Some(task) = event["taskId"].as_str()
        {
            let _ = state
                .events
                .send(json!({"type":"async-questions.changed","projectId":project,"taskId":task}));
        }
        let notification = (state.native_events.receiver_count() > 0)
            .then(|| native::notification(&event))
            .flatten();
        if state.streams.publish(&project, event).await {
            state.activity_changed();
        }
        if let Some(event) = notification {
            let name = state
                .streams
                .task_name(&project, event["taskId"].as_str().unwrap_or_default())
                .await;
            let _ = state
                .native_events
                .send(json!({"projectId":project,"event":event,"taskName":name}));
        }
        return true;
    }
    if let Some(project) = msg["snapshotProjectId"].as_str() {
        state
            .streams
            .observe_snapshot(project, &msg["result"])
            .await;
        let checkpoint = state.streams.checkpoint(project).await;
        msg["result"] = json!({"checkpoint":checkpoint,"snapshot":msg["result"].take()});
    }
    false
}
pub async fn start_link(state: &App) -> io::Result<JoinHandle<()>> {
    let target = state.clone();
    let source = state.clone();
    state
        .link
        .start(
            &state.config.application_directory,
            move |message| {
                let target = target.clone();
                async move {
                    ensure(&target)
                        .await?
                        .write(&message, Instant::now() + Duration::from_secs(45))
                        .await
                        .map_err(io::Error::other)
                }
            },
            move |message| {
                let source = source.clone();
                async move {
                    let Some(mut message) = message else {
                        source.streams.invalidate().await;
                        return Value::Null;
                    };
                    observe(&source.shared, &mut message).await;
                    message
                }
            },
        )
        .await
}

async fn ensure(state: &Server) -> io::Result<Arc<Transport>> {
    let mut host = state.host.running.lock().await;
    // 断线会先唤醒请求，进程回收和任务目录恢复随后才完成。新请求在锁内等旧宿主
    // 收尾，等待被取消时仍保留监督任务，避免提前启动第二个写入者。
    if let Some(running) = host.as_mut()
        && running.transport.stopped.is_cancelled()
    {
        if let Err(err) = (&mut running.worker).await {
            eprintln!("ACP host worker failed: {err}");
        }
        *host = None;
    }
    if state.host.closing.is_cancelled() {
        return Err(io::ErrorKind::BrokenPipe.into());
    }
    if host.as_ref().is_none_or(|h| h.worker.is_finished()) {
        let config = &state.bootstrap;
        // 设置页可能在首个任务前探测 Agent。其工作目录必须在启动宿主前存在。
        let directory = config.application_directory.join("engines/acp");
        tokio::fs::create_dir_all(&directory)
            .await
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))?;
        let mut command = Command::new(&config.acp_host);
        if let Some(path) = &config.managed_path {
            command.env("PATH", path);
        }
        // 仅嵌入测试会显式传入脚本。CLI 始终直接执行本机编译宿主。
        if let Some(script) = &config.acp_host_script {
            command.arg(script);
        }
        let guard = ProcessGuard::configure(&mut command, |event, message| {
            if event != "acp_host_process_exited" {
                eprintln!("{event}: {message}");
            }
        })
        .map_err(io::Error::other)?;
        let mut child = command
            .env_remove("CODEXLY_LAN_PASSWORD")
            .arg(directory)
            .arg(&config.application_directory)
            .env("CODEXLY_APPLICATION_GENERATION", "1")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|err| {
                eprintln!("[错误] 无法启动 ACP 宿主，{err}");
                io::Error::from(io::ErrorKind::BrokenPipe)
            })?;
        let guard = guard.attach(&child).map_err(io::Error::other)?;
        let stdin = child.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let stdout = child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
        let (transport, writes) = Transport::new(
            state.link.clone(),
            MAX_FRAME,
            32 * 1024 * 1024,
            |failed, reason, _| {
                if failed {
                    eprintln!("{reason}");
                }
            },
        );
        let (catalog, requests) = mpsc::channel(64);
        let mut tasks = JoinSet::new();
        tasks.spawn(acp_transport::writer_loop(stdin, writes, transport.clone()));
        let catalog_worker = tokio::spawn(acp_transport::catalog_loop(
            requests,
            state.catalog.clone(),
            transport.clone(),
        ));
        tasks.spawn(read_host(
            stdout,
            transport.clone(),
            catalog,
            state.shared.clone(),
        ));
        let store = state.catalog.clone();
        let streams = state.streams.clone();
        let supervisor = transport.clone();
        let worker = tokio::spawn(async move {
            supervisor
                .supervise(tasks, catalog_worker, child, guard)
                .await;
            let link = &supervisor.link;
            if let Err(err) = link.recover_host_exit(store).await {
                eprintln!("ACP host recovery failed: {err}");
            }
            streams.invalidate().await;
        });
        *host = Some(Running { transport, worker });
    }
    host.as_ref()
        .map(|host| host.transport.clone())
        .ok_or_else(|| io::ErrorKind::BrokenPipe.into())
}

// 只清理已启动的本机宿主或转交持锁端，不能因为移除空项目而启动宿主。
pub async fn release_project(state: &Server, id: &str) {
    if state.link.is_owner()
        && state
            .host
            .running
            .lock()
            .await
            .as_ref()
            .is_none_or(|h| h.worker.is_finished())
    {
        return;
    }
    let release = call(
        state,
        "project.release",
        json!({"projectId":id}),
        Value::Null,
    );
    if !matches!(
        tokio::time::timeout(Duration::from_secs(3), release).await,
        Ok(Ok(_))
    ) {
        eprintln!("ACP project release failed");
    }
}

async fn request(state: &Server, method: &'static str, params: Value) -> Response {
    match call(state, method, params, Value::Null).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e,
    }
}
#[derive(Clone)]
pub struct NotSubmitted;

pub async fn call(
    state: &Server,
    method: &'static str,
    params: Value,
    scope: Value,
) -> Result<Value, Response> {
    let unavailable = || {
        error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROVIDER_ERROR",
            "ACP host unavailable",
        )
    };
    let deadline = Instant::now() + Duration::from_secs(360);
    let invoke = async {
        let msg = json!({"method":method,"scope":scope,"params":params});
        match state.link.route(msg).await? {
            Route::Reply(response) => Ok(response),
            Route::Local(message) => ensure(state)
                .await?
                .request(message, deadline)
                .await
                .map_err(io::Error::other),
        }
    };
    match tokio::time::timeout_at(deadline, invoke).await {
        Ok(Ok(mut msg)) if msg.get("result").is_some() => Ok(msg["result"].take()),
        Ok(Ok(msg)) => {
            let code = msg["error"].as_str().unwrap_or_default();
            // 安装和目录读取共用宿主生成的脱敏诊断，沿用设置页识别的 HTTP 错误契约。
            if matches!(method, "agents.install" | "agents.list")
                && let Some(detail) = code.strip_prefix("ACP_AGENT_INSTALL_FAILED:")
                && !detail.trim().is_empty()
            {
                return Err(error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "ACP_AGENT_INSTALL_FAILED",
                    detail,
                ));
            }
            let rejected = codexly_service::local_catalog::confirmed_not_submitted(code);
            let mut response=match code {
                "ACP_PROJECT_CAPACITY"=>(StatusCode::SERVICE_UNAVAILABLE,Json(json!({"code":"ACP_PROJECT_CAPACITY","message":"ACP project capacity reached","retryable":true}))).into_response(),
                "ACP_AUTH_REQUIRED"|"ACP_MODEL_UNAVAILABLE"=>error(StatusCode::CONFLICT,code,code),
                "SUBMISSION_OUTCOME_UNKNOWN"=>error(StatusCode::CONFLICT,code,"Submission outcome is unknown"),
                "ATTACHMENT_NOT_FOUND"=>error(StatusCode::NOT_FOUND,code,"Attachment not found"),
                "TURN_NOT_RUNNING"=>error(StatusCode::CONFLICT,code,"Turn is not running"),
                "TASK_NOT_FOUND"=>error(StatusCode::NOT_FOUND,code,"Queued submission was not found"),
                "ACP_HOST_REQUEST_FAILED"=>error(StatusCode::BAD_GATEWAY,"PROVIDER_ERROR","ACP request failed"),
                _ if rejected=>error(StatusCode::BAD_GATEWAY,"PROVIDER_ERROR",code),
                _=>unavailable(),
            };
            if rejected {
                response.extensions_mut().insert(NotSubmitted);
            }
            Err(response)
        }
        _ => Err(unavailable()),
    }
}
pub async fn registry(
    State(state): State<App>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    request(&state,"agents.list",json!({"cached":q.get("cached").is_some_and(|s|s=="true"),"refresh":q.get("refresh").is_some_and(|s|s=="true")})).await
}
pub async fn progress(State(state): State<App>) -> Response {
    request(&state, "agents.progress", json!({})).await
}
pub async fn agent(
    State(state): State<App>,
    Path(engine): Path<String>,
    uri: axum::http::Uri,
) -> Response {
    if !codexly_service::valid_agent_engine(&engine) {
        return invalid();
    }
    let method = match uri.path().rsplit('/').next().unwrap_or_default() {
        "defaults" => "settings.read",
        "quota" => "agent.quota",
        "providers" => "providers.list",
        "config-cache" => "settings.cache.read",
        "settings-snapshot" => "settings.snapshot.read",
        _ => return missing(),
    };
    request(&state, method, json!({"engine":engine})).await
}
pub async fn inspect(State(state): State<App>, Path(engine): Path<String>) -> Response {
    if !codexly_service::valid_agent_engine(&engine) {
        return invalid();
    }
    request(&state, "agent.inspect", json!({"engine":engine})).await
}
pub async fn refresh(
    State(state): State<App>,
    Path(engine): Path<String>,
    uri: axum::http::Uri,
) -> Response {
    if !codexly_service::valid_agent_engine(&engine) {
        return invalid();
    }
    let method = match uri.path().rsplit('/').next().unwrap_or_default() {
        "config-cache" => "settings.cache.refresh",
        "settings-snapshot" => "settings.snapshot.refresh",
        _ => return missing(),
    };
    request(&state, method, json!({"engine":engine})).await
}
pub async fn task(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    uri: axum::http::Uri,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Response, Response> {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    if uri.path().ends_with("/queue") {
        let scope = tasks::scope(&state, id, task).await?;
        return call(&state, "queue.list", json!({"taskId":task}), scope)
            .await
            .map(|v| Json(v).into_response());
    }
    let (scope, local_only) = tasks::catalog_scope(&state, id, task).await?;
    if q.get("export").is_some_and(|v| v == "conversation") {
        let failed = || {
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                "Conversation export failed",
            )
        };
        let file = codexly_service::conversation_export::export(id, task, None, |cursor| {
            let response = call(
                &state,
                "task.read",
                json!({"taskId":task,"localOnly":local_only,"cursor":cursor,"summary":false}),
                scope.clone(),
            );
            async move {
                let mut result = response
                    .await
                    .map_err(|_| io::Error::other("Cannot read history"))?;
                Ok(result["snapshot"].take())
            }
        })
        .await
        .map_err(|_| failed())?;
        let file = tokio::fs::File::from_std(file);
        let size = file.metadata().await.map_err(|_| failed())?.len();
        return Response::builder()
            .header("content-type", "application/json")
            .header(
                "content-disposition",
                "attachment; filename=codexly-conversation.json",
            )
            .header("cache-control", "no-store")
            .header("content-length", size)
            .body(axum::body::Body::from_stream(
                tokio_util::io::ReaderStream::new(file),
            ))
            .map_err(|_| failed());
    }
    let params = json!({
        "taskId": task,
        "localOnly": local_only,
        "cursor": q.get("cursor"),
        "summary": q.get("summary").is_some_and(|v| v == "true")
    });
    call(&state, "task.read", params, scope)
        .await
        .map(|v| Json(v).into_response())
}

pub async fn models(State(state): State<App>) -> Response {
    request(&state, "agent.models", json!({"engine":"codex"})).await
}

type Params = HashMap<String, String>;

pub async fn navigation(
    State(state): State<App>,
    Path(path): Path<Params>,
) -> Result<Json<Value>, Response> {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    submissions::project(&state, id).await?;
    let snapshot = state
        .catalog
        .read_navigable(id, task, async {
            let (scope, local_only) = tasks::catalog_scope(&state, id, task).await?;
            call(
                &state,
                "task.read",
                json!({"taskId":task,"localOnly":local_only}),
                scope,
            )
            .await
        })
        .await
        .map_err(|_| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "PROVIDER_ERROR",
                "Task catalog unavailable",
            )
        })?
        .transpose()?;
    Ok(Json(json!({"task":snapshot})))
}

pub async fn action(
    State(state): State<App>,
    Path(path): Path<Params>,
    uri: axum::http::Uri,
    method: axum::http::Method,
    body: Input,
) -> Result<Response, Response> {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    let input = if method == axum::http::Method::GET {
        json!({})
    } else {
        body.map_err(|_| invalid())?.0
    };
    let fields = input.as_object().ok_or_else(invalid)?;
    let mut status = StatusCode::OK;
    let mut params = json!({"taskId":task});
    let op = match uri.path().rsplit('/').next() {
        Some("memory") => "session.memory",
        Some("unsubscribe") if fields.is_empty() => "session.unsubscribe",
        Some("background-terminals") => "session.terminals",
        Some("mcp-servers") => "session.mcp",
        Some("terminate") if fields.is_empty() => {
            params["terminalId"] = json!(path["terminal"]);
            "session.terminate"
        }
        Some("compact") if fields.is_empty() => {
            status = StatusCode::ACCEPTED;
            "session.compact"
        }
        Some("stop")
            if fields
                .keys()
                .all(|k| matches!(k.as_str(), "taskId" | "backgroundTaskId"))
                && input
                    .get("backgroundTaskId")
                    .is_none_or(|v| v.as_str().is_some_and(|s| !s.is_empty())) =>
        {
            if input["taskId"] != *task {
                return Err(missing());
            }
            params["input"] = input;
            status = StatusCode::ACCEPTED;
            "session.stop"
        }
        Some("retry")
            if fields.is_empty()
                || fields.len() == 1
                    && matches!(
                        input["action"].as_str(),
                        Some("refresh" | "reload" | "reconnect")
                    ) =>
        {
            params["input"] = input;
            "session.reload"
        }
        Some("feedback")
            if fields.len() == 3
                && input["includeLogs"].is_boolean()
                && input["classification"]
                    .as_str()
                    .is_some_and(|s| (1..=100).contains(&s.encode_utf16().count()))
                && input["reason"]
                    .as_str()
                    .is_some_and(|s| (1..=4000).contains(&s.encode_utf16().count())) =>
        {
            params["input"] = input;
            "session.feedback"
        }
        Some("review") if fields.len() == 1 && input["target"].is_object() => {
            params["input"] = input;
            status = StatusCode::CREATED;
            "session.review"
        }
        _ => return Err(invalid()),
    };
    let scope = if op == "session.unsubscribe" {
        tasks::catalog_scope(&state, id, task).await?.0
    } else {
        tasks::scope(&state, id, task).await?
    };
    Ok((status, Json(call(&state, op, params, scope).await?)).into_response())
}
