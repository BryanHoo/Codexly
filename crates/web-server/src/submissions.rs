use super::*;
use axum::{
    extract::Path,
    http::{HeaderMap, Method, Uri},
};
use codexly_service::{encoding::encode_lower_hex, valid_agent_engine};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

type Reply = Result<Response, Response>;
pub fn conflict() -> Response {
    error(
        StatusCode::CONFLICT,
        "IDEMPOTENCY_CONFLICT",
        "Submission already reserved or changed",
    )
}

pub async fn project(state: &Server, id: &str) -> Result<Value, Response> {
    tasks::access(state)
        .project_scope(&state.catalog, id)
        .await
        .map_err(tasks::failure)
}

fn workspace_path(input: &Value) -> Result<Option<&str>, ()> {
    input
        .get("workspacePath")
        .map(|v| v.as_str().ok_or(()))
        .transpose()
}

pub async fn preview(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    body: Input,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let engine = &path["engine"];
    let Json(mut input) = body.map_err(|_| invalid())?;
    if !valid_agent_engine(engine) || !input.is_object() {
        return Err(invalid());
    }
    let scope =
        tasks::workspace_scope(&state, id, workspace_path(&input).map_err(|_| invalid())?).await?;
    if let Some(fields) = input.as_object_mut() {
        fields.remove("workspacePath");
    }
    input["engine"] = json!(engine);
    Ok(Json(host::call(&state, "settings.preview", input, scope).await?).into_response())
}

pub async fn stop(State(state): State<App>, Path(path): Path<HashMap<String, String>>) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let key = &path["key"];
    let scope = project(&state, id).await?;
    host::call(&state, "prompt.stop", json!({"idempotencyKey":key}), scope).await?;
    Ok(Json(json!({})).into_response())
}

pub async fn submit(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    headers: HeaderMap,
    body: Input,
) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let key = key(&headers)?;
    let result = start(&state, id, key, input, Source::Client).await?;
    Ok((StatusCode::CREATED, Json(result)).into_response())
}

pub fn key(headers: &HeaderMap) -> Result<&str, Response> {
    headers
        .get("idempotency-key")
        .and_then(|s| s.to_str().ok())
        .filter(|s| !s.trim().is_empty() && s.len() <= 128)
        .ok_or_else(invalid)
}

pub fn task_id(id: &str, key: &str) -> String {
    // 旧任务的提交身份使用 web 前缀，桌面重连也必须复用相同的 ID。
    mutations::scoped_id("web", id, key)
}

pub fn identity(id: &str, task: &str, key: &str, input: &Value) -> Value {
    let mut canonical = input.clone();
    canonical.sort_all_objects();
    let mut identity = json!({"projectId":id,"taskId":task,"key":key,"fingerprint":encode_lower_hex(Sha256::digest(canonical.to_string()))});
    // 0.74.1 联合构建保留 JSON 键顺序，单独构建按键名排序。只把原序摘要用于
    // 核验已经落盘的同一请求，新回执始终按全部嵌套对象排序。
    let ordered = encode_lower_hex(Sha256::digest(input.to_string()));
    if identity["fingerprint"] != ordered {
        identity["orderedFingerprint"] = Value::String(ordered);
    }
    // 旧版只对 (项目, 原始宿主参数) 签名。候选指纹只能由后台还原，不能接受客户端提供的摘要。
    if task.starts_with("acp-") || input.get("taskId").is_some() || input.is_array() {
        let mut params = json!({"taskId":task,"idempotencyKey":key});
        if input[0] == "turn.steer" {
            params["turnId"] = input[1].clone();
            params["input"] = input[2]["input"].clone();
        } else {
            for name in [
                "input",
                "initialConfig",
                "configOverrides",
                "continuationSourceTaskId",
                "recoveryKey",
            ] {
                if !input[name].is_null() {
                    params[name] = input[name].clone();
                }
            }
        }
        params.sort_all_objects();
        identity["previousFingerprint"] = json!(encode_lower_hex(Sha256::digest(
            json!([id, params]).to_string()
        )));
    }
    identity
}

pub enum Source {
    Client,
    Plan(Value),
    LegacyTurn(Value),
}

pub async fn start(
    state: &Server,
    id: &str,
    key: &str,
    input: Value,
    origin: Source,
) -> Result<Value, Response> {
    if input["type"] != "acp-prompt"
        || !codexly_service::acp_task_management::valid_prompt_config(&input)
    {
        return Err(invalid());
    }
    let first = input.get("taskId").is_none();
    let source = match input.get("recoveryKey") {
        None => None,
        Some(Value::String(source))
            if first
                && input.get("initialConfig").is_some()
                && !source.trim().is_empty()
                && source.len() <= 128
                && source != key =>
        {
            Some(source)
        }
        _ => return Err(invalid()),
    };
    let workspace = workspace_path(&input).map_err(|_| invalid())?;
    let engine = input["engine"].as_str().unwrap_or("codex");
    if !valid_agent_engine(engine) {
        return Err(invalid());
    }
    // 在分配任务身份前校验接续来源，不能让失败请求留下错误目录的空任务。
    let continuation = if let Some(value) = input.get("continuationSourceTaskId") {
        if !first || workspace.is_some() {
            return Err(invalid());
        }
        let source_id = value.as_str().ok_or_else(invalid)?;
        codexly_service::acp_task_management::continuation_workspace(
            &state.catalog,
            id,
            source_id,
            engine,
        )
        .await
        .map_err(|_| invalid())?
    } else {
        None
    };
    let _delivery = mutations::lock_submission(state, id, key).await;
    // 0.68.0 Web 在旧表中按项目和提交键保留完整请求与回执。必须先核对旧记录，
    // 否则升级前已发送但未收到响应的请求会分配新任务，再次调用智能体。
    let store = &state.catalog;
    let legacy = store
        .call("acp.submission.previous", json!({"projectId":id,"key":key}))
        .await
        .map_err(|_| conflict())?;
    let mut previous_task = None;
    if let Some(raw) = legacy.as_str() {
        let mut record: Value = serde_json::from_str(raw).map_err(|_| conflict())?;
        // 旧指纹是按键排序的 JSON，直接比较字段，避免因序列化顺序不同误判。
        if record["fingerprint"]
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .as_ref()
            != Some(&input)
        {
            return Err(conflict());
        }
        match record["stage"].as_str() {
            Some("started" | "completed") => {
                let result = record["result"].take();
                let task = result["taskId"].as_str().ok_or_else(conflict)?;
                if input.get("taskId").is_some_and(|v| v != task)
                    || result["turn"]["id"].as_str().is_none_or(str::is_empty)
                {
                    return Err(conflict());
                }
                tasks::owned_workspace(state, id, task).await?;
                return Ok(result);
            }
            Some("ready") if record.get("result").is_none() => {
                // 只有明确尚未投递的记录可以重试，已建好的首发任务不能再创建一次。
                if first && let Some(task) = record.get("task") {
                    previous_task = Some(task["id"].as_str().ok_or_else(conflict)?.to_owned());
                }
            }
            _ => return Err(unknown_outcome()),
        }
    }
    // 旧记录已按完整请求（含 recoveryKey）核对并绑定任务，说明旧库已完成转交，
    // 不再向新账本申请第二次转交。后续投递仍需在新账本中独占当前提交键。
    let source = source.filter(|_| previous_task.is_none());
    // 首发在调用宿主之前固定任务身份，跨进程重试也只能占用同一个 SQLite 回执。
    let create = first && source.is_none() && previous_task.is_none();
    let task = if let Some(source) = source {
        state
            .catalog
            .call("acp.submission.task", json!({"projectId":id,"key":source}))
            .await
            .map_err(|_| conflict())?
            .as_str()
            .ok_or_else(conflict)?
            .to_owned()
    } else if let Some(task) = previous_task {
        task
    } else if first {
        tasks::creation_id(state, id, key).await?
    } else {
        input["taskId"].as_str().ok_or_else(invalid)?.to_owned()
    };
    let mut identity = identity(id, &task, key, &input);
    let restored = match origin {
        Source::Plan(prompt) => Some(prompt),
        Source::Client => None,
        Source::LegacyTurn(mut options) => {
            // 原回执只绑定正文。兼容该指纹，新回执额外绑定全部选项。选项仅取自
            // 已通过宿主校验的回合入口，普通提交不能向账本注入任务设置。
            options.sort_all_objects();
            let previous = identity["fingerprint"].take();
            let turn = json!(["turn.start", previous, options]);
            identity["fingerprint"] = json!(encode_lower_hex(Sha256::digest(turn.to_string())));
            identity["previousTurnFingerprint"] = previous;
            identity["turnOptions"] = options;
            None
        }
    };
    // 上传在成功后不再可读，跨实例或重启重试须先核对持久回执。计划使用独立的资源副本。
    let uploads = restored.is_none()
        && input["input"]["attachments"]
            .as_array()
            .is_some_and(|a| !a.is_empty());
    let completed = if uploads {
        replay(state, &identity).await?
    } else {
        None
    };
    let text = match restored {
        Some(prompt) => attachments::restored_prompt(prompt).await?,
        None if completed.is_some() => Value::Null,
        None => attachments::prompt(state, id, &input["input"]).await?,
    };
    let record = if create {
        tasks::create(
            state,
            id,
            engine,
            &task,
            continuation.as_deref().or(workspace),
        )
        .await?
    } else {
        store.owned_task(id, &task).await.map_err(|_| missing())?
    };
    let (scope, cwd) = tasks::resolve_task(state, &record).await?;
    if !record["provider"].as_str().is_some_and(valid_agent_engine)
        || !create && workspace.is_some_and(|p| p != cwd)
        || input
            .get("engine")
            .is_some_and(|e| *e != record["provider"])
    {
        return Err(invalid());
    }
    let mut params = json!({"taskId":task,"input":text,"idempotencyKey":key});
    for name in [
        "initialConfig",
        "configOverrides",
        "continuationSourceTaskId",
    ] {
        if !input[name].is_null() {
            params[name] = input[name].clone()
        }
    }
    let checkpoint = state.streams.checkpoint(id).await;
    if let Some(source) = source {
        identity["sourceKey"] = json!(source);
        let transfer = store
            .call("acp.submission.recover", identity.clone())
            .await
            .map_err(|_| conflict())?;
        if !matches!(transfer["status"].as_str(), Some("available" | "completed")) {
            return Err(conflict());
        }
    }
    let turn = if let Some(turn) = completed {
        turn
    } else {
        let turn = deliver(state, "prompt.start", identity, params, scope).await?;
        if uploads {
            attachments::consume(state, id, &input["input"]["attachments"]).await;
        }
        turn
    };
    let mut result = json!({"taskId":task,"turn":turn,"checkpoint":checkpoint});
    if first {
        result["createdTask"] = json!(
            codexly_service::local_catalog::sidebar::map_task(&record).map_err(|_| invalid())?
        )
    }
    Ok(result)
}

// 引导重试先读回执，避免回合已结束或附件已清理时丢失上次的真实结果。
pub async fn replay(state: &Server, identity: &Value) -> Result<Option<Value>, Response> {
    let mut receipt = state
        .catalog
        .call("acp.submission.read", identity.clone())
        .await
        .map_err(|_| conflict())?;
    match receipt["status"].as_str() {
        Some("available") => Ok(None),
        Some("completed") => Ok(Some(receipt["result"].take())),
        _ => Err(receipt_error(&receipt)),
    }
}

fn unknown_outcome() -> Response {
    error(
        StatusCode::CONFLICT,
        "SUBMISSION_OUTCOME_UNKNOWN",
        "Submission outcome is unknown",
    )
}

fn receipt_error(receipt: &Value) -> Response {
    if receipt["status"] == "unknown" {
        unknown_outcome()
    } else {
        conflict()
    }
}

// 预读不占用发送权。校验完成后再用同一事务竞争回执，只有明确未提交才能释放。
pub async fn deliver(
    state: &Server,
    method: &'static str,
    mut identity: Value,
    params: Value,
    scope: Value,
) -> Result<Value, Response> {
    let store = &state.catalog;
    let mut receipt = store
        .call("acp.submission.begin", identity.clone())
        .await
        .map_err(|e| {
            if identity.get("turnOptions").is_some() {
                settings::failure(e)
            } else {
                conflict()
            }
        })?;
    match receipt["status"].as_str() {
        Some("reserved") => (),
        Some("completed") => return Ok(receipt["result"].take()),
        _ => return Err(receipt_error(&receipt)),
    }
    let result = match host::call(state, method, params, scope).await {
        Ok(result) => result,
        Err(response) => {
            if response.extensions().get::<host::NotSubmitted>().is_some() {
                store
                    .call("acp.submission.retry", identity)
                    .await
                    .map_err(|_| conflict())?;
            }
            return Err(response);
        }
    };
    // 写入只确认保存状态，只有重放才会读出结果。首次投递需保留宿主回执，落库成功后再返回。
    identity["result"] = result.clone();
    let saved = store
        .call("acp.submission.complete", identity)
        .await
        .map_err(|_| conflict())?;
    if saved["status"] != "completed" {
        return Err(conflict());
    }
    Ok(result)
}

pub async fn queue(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    uri: Uri,
    method: Method,
    body: Input,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    let scope = tasks::scope(&state, id, task).await?;
    let mut params = json!({"taskId":task});
    let mut status = StatusCode::OK;
    let mut uploads = Value::Null;
    if let Ok(Json(input)) = &body {
        if let Some(version) = input.get("expectedRevision") {
            if !path.contains_key("item") && !uri.path().ends_with("/start")
                || version
                    .as_u64()
                    .is_none_or(|n| !(1..=9_007_199_254_740_991).contains(&n))
            {
                return Err(invalid());
            }
            params["expectedRevision"] = version.clone();
        }
    } else if method == Method::DELETE
        && !matches!(body, Err(JsonRejection::MissingJsonContentType(_)))
    {
        return Err(invalid());
    }
    let op = if method == Method::DELETE {
        params["queuedSubmissionId"] = json!(path["item"]);
        "queue.delete"
    } else {
        let Json(mut input) = body.map_err(|_| invalid())?;
        if let Some(item) = path.get("item") {
            attachments::queue_prompt(&state, id, &scope, item, &mut params, &input["input"])
                .await?;
            uploads = input["input"]["attachments"].take();
            params["status"] = input["status"].clone();
            params["queuedSubmissionId"] = json!(item);
            "queue.update"
        } else if uri.path().ends_with("/start") {
            // 省略回合才允许队列自行选择启动或引导。非法目标不能降级为无条件发送。
            for (key, value) in input.as_object().ok_or_else(invalid)? {
                if key == "expectedRevision" {
                    continue;
                }
                let id = value
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(invalid)?;
                match key.as_str() {
                    "queuedSubmissionId" => (),
                    "expectedTurnId" if id.chars().count() <= 128 => (),
                    _ => return Err(invalid()),
                }
                params[key] = value.clone();
            }
            "queue.start"
        } else if uri.path().ends_with("/reorder") {
            if let Some(ids) = input.get("expectedIds") {
                if !ids.as_array().is_some_and(|a| {
                    a.len() <= 128 && a.iter().all(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                }) {
                    return Err(invalid());
                }
                params["expectedIds"] = ids.clone();
            }
            params["queuedSubmissionIds"] = input["queuedSubmissionIds"].clone();
            "queue.reorder"
        } else {
            let message = input["clientUserMessageId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(invalid)?
                .to_owned();
            input["input"].sort_all_objects();
            let fingerprint = encode_lower_hex(Sha256::digest(input["input"].to_string()));
            params["input"] = match attachments::prompt(&state, id, &input["input"]).await {
                Ok(prompt) => prompt,
                Err(error) if error.status() == StatusCode::NOT_FOUND => {
                    // 临时上传已经消费时，只允许按任务和完整请求指纹重放已确认的消息。
                    let lookup = json!({
                        "action": "receipt", "taskId": task, "projectId": id,
                        "clientUserMessageId": message, "text": input["input"]["text"],
                        "fingerprint": fingerprint
                    });
                    let saved = state
                        .catalog
                        .call("acp.queue", lookup)
                        .await
                        .map_err(|_| conflict())?;
                    if saved["messageConflict"] == true {
                        return Err(conflict());
                    }
                    let Some(item) = saved.get("queueReplay") else {
                        return Err(error);
                    };
                    let queue = host::call(&state, "queue.list", params, scope).await?;
                    return Ok((
                        StatusCode::CREATED,
                        Json(json!({"queuedSubmission":item,"queue":queue})),
                    )
                        .into_response());
                }
                Err(error) => return Err(error),
            };
            uploads = input["input"]["attachments"].take();
            params["clientUserMessageId"] = json!(message);
            params["messageFingerprint"] = json!(fingerprint);
            status = StatusCode::CREATED;
            "queue.add"
        }
    };
    let result = host::call(&state, op, params, scope).await?;
    attachments::consume(&state, id, &uploads).await;
    Ok((status, Json(result)).into_response())
}
