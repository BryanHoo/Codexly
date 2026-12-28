mod config;
mod interaction;
mod output;
mod quota;
mod server;
mod session;
mod subagent;
mod turn;

use agent_client_protocol::{
    Agent, Client, Error, Lines, Result, UntypedMessage,
    v1::{
        ConnectionTo,
        schema::{CancelNotification, ClientRequest, SessionConfigOptionValue},
    },
};
use futures_util::{SinkExt, TryStreamExt};
use serde_json::{Value, json};
use server::{Server, failure};
use session::{Open, Session};
use std::{
    collections::HashMap,
    env, io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{Mutex, mpsc, watch},
    time::{Instant, timeout},
};
use tokio_util::{
    codec::{FramedRead, FramedWrite, LinesCodec},
    sync::CancellationToken,
};

type Connection = ConnectionTo<Client>;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn string(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(Error::invalid_params)
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn timestamp(v: &Value) -> Option<String> {
    Some(format!(
        "{:.3}",
        jiff::Timestamp::from_millisecond(v.as_i64()?).ok()?
    ))
}
fn segment(id: &str) -> Result<String> {
    if matches!(id, "" | "." | "..") {
        return Err(Error::invalid_params());
    }
    const RESERVED: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
        .add(b'/')
        .add(b'\\')
        .add(b'%')
        .add(b'?')
        .add(b'#');
    Ok(percent_encoding::utf8_percent_encode(id, RESERVED).to_string())
}
fn session_path(id: &str) -> Result<String> {
    Ok(format!("/session/{}", segment(id)?))
}

fn notify(cx: &Connection, id: &str, update: Value) -> Result<()> {
    let mut params = json!({"sessionId": id});
    params["update"] = update;
    cx.send_notification(UntypedMessage {
        method: "session/update".into(),
        params,
    })
}

#[derive(Default, Clone, Copy)]
struct Capabilities {
    form: bool,
    notices: bool,
    compaction: bool,
    subagents: bool,
}

struct State {
    cwd: PathBuf,
    current: watch::Sender<Arc<Server>>,
    auth: Mutex<()>,
    refresh: Mutex<Option<Instant>>,
    caps: Mutex<Capabilities>,
    sessions: Mutex<HashMap<String, Arc<Mutex<Session>>>>,
    turns: Mutex<HashMap<String, turn::Running>>,
}

impl State {
    fn server(&self) -> Arc<Server> {
        self.current.borrow().clone()
    }
    async fn session(&self, id: &str) -> Result<Arc<Mutex<Session>>> {
        self.sessions
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| failure("CodeFree O 会话尚未打开"))
    }

    async fn request(self: &Arc<Self>, cx: &Connection, req: ClientRequest) -> Result<Value> {
        use ClientRequest::*;
        match req {
            InitializeRequest(p) => {
                let caps = p.client_capabilities;
                let session = caps.session.unwrap_or_default();
                *self.caps.lock().await = Capabilities {
                    form: caps.elicitation.is_some_and(|e| e.form.is_some()),
                    notices: session.notices.is_some(),
                    compaction: session.compaction.is_some(),
                    subagents: caps.subagents.is_some(),
                };
                let server = self.server();
                return Ok(json!({
                    "protocolVersion": 1,
                    "_meta": {
                        "codexly.dev/codefree": 1,
                        "codexly.dev/signedIn": server.signed_in(),
                        "steering": {"supported": server.supports_steering()},
                        "codexly.dev/cliVersion": server.version
                    },
                    "agentInfo": {"name": "CodeFree O", "version": env!("CARGO_PKG_VERSION")},
                    "authMethods": [{"id": "codefree-browser", "name": "CodeFree O"}],
                    "agentCapabilities": {
                        "_meta": {"codexly/account-quota": 1, "codexly/native-image-files": 1},
                        "auth": {"logout": {}},
                        "loadSession": true,
                        "mcpCapabilities": {"http": true},
                        "promptCapabilities": {"image": true, "embeddedContext": true},
                        "sessionCapabilities": {
                            "additionalDirectories": {}, "delete": {}, "close": {},
                            "resume": {}, "fork": {}, "list": {}
                        }
                    }
                }));
            }
            AuthenticateRequest(ref p) if &*p.method_id.0 != "codefree-browser" => {
                return Err(Error::invalid_params());
            }
            AuthenticateRequest(_) | LogoutRequest(_) => {
                let login = matches!(req, AuthenticateRequest(_));
                let _guard = self.auth.lock().await;
                timeout(
                    Duration::from_secs(135),
                    self.server().authenticate(&self.cwd, login),
                )
                .await
                .map_err(|_| Error::auth_required())??;
                return Ok(json!({}));
            }
            _ => self.server().check_auth()?,
        }
        match req {
            NewSessionRequest(p) => {
                self.bind(
                    cx,
                    Open::New,
                    p.cwd,
                    p.additional_directories,
                    p.mcp_servers,
                )
                .await
            }
            ResumeSessionRequest(p) => {
                self.bind(
                    cx,
                    Open::Resume(p.session_id.to_string()),
                    p.cwd,
                    p.additional_directories,
                    p.mcp_servers,
                )
                .await
            }
            LoadSessionRequest(p) => {
                self.bind(
                    cx,
                    Open::Load(p.session_id.to_string()),
                    p.cwd,
                    p.additional_directories,
                    p.mcp_servers,
                )
                .await
            }
            ForkSessionRequest(p) => {
                if p.cursor_id.is_some() {
                    return Err(Error::new(-32602, "CodeFree O 仅支持完整会话分支"));
                }
                self.bind(
                    cx,
                    Open::Fork(p.session_id.to_string()),
                    p.cwd,
                    p.additional_directories,
                    p.mcp_servers,
                )
                .await
            }
            ListSessionsRequest(p) => self.list(p).await,
            CloseSessionRequest(p) => {
                self.sessions.lock().await.remove(p.session_id.0.as_ref());
                Ok(json!({}))
            }
            DeleteSessionRequest(p) => {
                let id = p.session_id.0.as_ref();
                if self.turns.lock().await.contains_key(id) {
                    return Err(failure("请先取消运行中的会话"));
                }
                let (server, cwd, _catalog) = if let Ok(handle) = self.session(id).await {
                    let session = handle.lock().await;
                    (
                        session.server.clone(),
                        session.cwd.clone(),
                        session.catalog.clone(),
                    )
                } else {
                    let server = self.server();
                    let catalog = server.catalog(&self.cwd).await;
                    (server, self.cwd.clone(), catalog)
                };
                server
                    .request(reqwest::Method::DELETE, &session_path(id)?, &cwd, None)
                    .await?;
                self.sessions.lock().await.remove(id);
                Ok(json!({}))
            }
            SetSessionConfigOptionRequest(p) => {
                let SessionConfigOptionValue::ValueId { value } = p.value else {
                    return Err(Error::invalid_params());
                };
                self.session(&p.session_id.0)
                    .await?
                    .lock()
                    .await
                    .set(&p.config_id.0, &value.0)
                    .await
            }
            SetSessionModeRequest(p) => {
                self.session(&p.session_id.0)
                    .await?
                    .lock()
                    .await
                    .set("mode", &p.mode_id.0)
                    .await?;
                Ok(json!({}))
            }
            ExtMethodRequest(p) if &*p.method == "_codexly/account/quota" => Ok(quota::view(
                &self.server().get(quota::PATH, &self.cwd).await?,
            )),
            ExtMethodRequest(p) if &*p.method == "_session/steering" => {
                let prompt =
                    serde_json::from_str(p.params.get()).map_err(|_| Error::invalid_params())?;
                self.steer(prompt).await
            }
            ExtMethodRequest(p) if &*p.method == "_codefree/refreshModel" => {
                let p: Value =
                    serde_json::from_str(p.params.get()).map_err(|_| Error::invalid_params())?;
                self.refresh(string(&p["id"])?, string(&p["model"])?).await
            }
            _ => Err(Error::method_not_found()),
        }
    }
}

async fn run() -> Result<()> {
    if env::args_os().nth(1).is_some_and(|s| s == "models") {
        let status = timeout(
            Duration::from_millis(4500),
            server::command().arg("models").status(),
        )
        .await;
        return if matches!(status,Ok(Ok(s)) if s.success()) {
            Ok(())
        } else {
            Err(Error::internal_error())
        };
    }
    let cwd = env::current_dir().map_err(|_| Error::internal_error())?;
    let initial = Server::start(&cwd, true).await?;
    let (current, mut backend) = watch::channel(initial);
    let state = Arc::new(State {
        cwd,
        current,
        auth: Mutex::new(()),
        refresh: Mutex::default(),
        caps: Mutex::default(),
        sessions: Mutex::default(),
        turns: Mutex::default(),
    });
    let cancel = state.clone();
    let input = FramedRead::new(
        tokio::io::stdin(),
        LinesCodec::new_with_max_length(64 * 1024 * 1024),
    )
    .map_err(io::Error::other);
    let output = SinkExt::<String>::sink_map_err(
        FramedWrite::new(tokio::io::stdout(), LinesCodec::new()),
        io::Error::other,
    );
    let service = Agent
        .v1()
        .name("codexly-codefree-o")
        .on_receive_request(
            async move |req: ClientRequest, reply, cx| {
                let state = state.clone();
                let client = cx.clone();
                let cancelled = reply.cancellation();
                // 入站回调只登记回合。等待 HTTP、权限与表单都放到连接任务里，否则 SDK 无法分派答复和取消。
                if let ClientRequest::PromptRequest(prompt) = req {
                    let id = prompt.session_id.to_string();
                    let token = CancellationToken::new();
                    let mut turns = state.turns.lock().await;
                    if turns.contains_key(&id) {
                        return reply.respond_with_error(failure("CodeFree O 会话正在执行"));
                    }
                    // 引导只投递给这一次 prompt。回合结束后接收端随之销毁，迟到的请求不能进入下一轮。
                    let (steer, requests) = mpsc::channel(1);
                    turns.insert(
                        id.clone(),
                        turn::Running {
                            cancel: token.clone(),
                            steer,
                        },
                    );
                    drop(turns);
                    return cx.spawn(async move {
                        let turn = state.prompt(&client, &id, prompt.prompt, &token, requests);
                        tokio::pin!(turn);
                        let result = tokio::select! {
                            result = &mut turn => result,
                            _ = cancelled.cancelled() => {
                                token.cancel();
                                turn.await
                            }
                        };
                        state.turns.lock().await.remove(&id);
                        reply.respond_with_result(result)
                    });
                }
                cx.spawn(async move {
                    let result = tokio::select! {
                        result = state.request(&client,req) => result,
                        _ = cancelled.cancelled() => Err(Error::request_cancelled()),
                    };
                    reply.respond_with_result(result)
                })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |p: CancelNotification, _cx| {
                if let Some(turn) = cancel.turns.lock().await.get(p.session_id.0.as_ref()) {
                    turn.cancel.cancel();
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_to(Lines::new(output, input));
    tokio::pin!(service);
    loop {
        let exited = backend.borrow_and_update().exited.clone();
        tokio::select! {
            biased;
            result = &mut service => return result,
            change = backend.changed() => if change.is_err() { return Ok(()); },
            _ = exited.cancelled() => return Err(failure("CodeFree O 服务已退出")),
        }
    }
}

async fn stop() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! { _=term.recv()=>{}, _=tokio::signal::ctrl_c()=>{} }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

fn main() -> std::process::ExitCode {
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return std::process::ExitCode::FAILURE;
    };
    let result = rt.block_on(async {
        tokio::select! {result=run()=>result, _=stop()=>Ok(())}
    });
    // Tokio stdin 可能仍在等待管道。服务退出或收到信号后不等阻塞读返回。
    rt.shutdown_background();
    if let Err(err) = result {
        if err.message.contains("超时") {
            eprintln!("{}", err.message);
        } else {
            eprintln!("CodeFree O ACP 启动或连接失败");
        }
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}
