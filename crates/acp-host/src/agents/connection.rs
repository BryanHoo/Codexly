mod children;
pub(super) mod cursors;
pub(super) mod generation;
pub(super) mod live;
pub(super) mod pool;
use super::*;
use agent_client_protocol::{
    Agent, Client, JsonRpcMessage, JsonRpcResponse, Lines, UntypedMessage,
    schema::ProtocolVersion,
    v1::{
        ConnectionTo,
        schema::{
            AuthMethod, AuthenticateRequest, BooleanConfigOptionCapabilities, ClientCapabilities,
            ClientSessionCapabilities, CloseSessionRequest, CompactionCapabilities,
            ElicitationCapabilities, ElicitationFormCapabilities, ElicitationUrlCapabilities,
            Implementation, InitialSessionConfigOption, InitializeRequest, InitializeResponse,
            LoadSessionRequest, LogoutRequest, NoticeCapabilities, PlanCapabilities,
            SessionConfigOptionValue, SessionConfigOptionsCapabilities, SubagentCapabilities,
        },
    },
};
use codexly_service::acp_process::ProcessGuard;
use futures_util::{SinkExt, TryStreamExt};
pub(crate) use live::{Live, SessionJob};
use std::{env, process::Stdio, time::Duration};
use tokio::{process::Command, sync::watch, time::timeout};
use tokio_util::codec::{FramedRead, FramedWrite, LinesCodec};

const DOCTOR: &str = "ACP_HOST_DOCTOR_FAILED";
use codefree::ENGINE as CODEFREE;

pub(crate) enum ReplayEvent {
    Start,
    Update(Value),
    Child(std::sync::Arc<Value>, Value),
    End,
}

type ReplaySender = tokio::sync::mpsc::Sender<ReplayEvent>;

pub(crate) enum Restore<'a> {
    Replay(ReplaySender),
    Fork {
        point: Option<(String, bool)>,
        child: &'a str,
        dir: &'a Path,
        slot: &'a mut Option<Live>,
    },
    Config {
        overrides: [Option<&'a Value>; 2],
        directories: Option<&'a Value>,
        change: Option<&'a Value>,
        state: bool,
        slot: Option<&'a mut Option<Live>>,
    },
}

pub(crate) enum SessionEdit<'a> {
    Rename(&'a str),
    Delete,
}

struct Fork {
    source: String,
    point: Option<(String, bool)>,
    initial: Vec<InitialSessionConfigOption>,
    reply: tokio::sync::oneshot::Sender<(String, Option<Value>)>,
}

enum Action<'a> {
    Rename(&'a str, &'a str),
    Delete(&'a str),
    Load(
        &'a str,
        &'a Path,
        ReplaySender,
        &'a mut bool,
        Vec<PathBuf>,
        &'a OnceLock<String>,
    ),
    Pool(&'a mut pool::Process),
    Doctor,
    Settings(settings::Request<'a>),
    Import(&'a Host),
    Resume(settings::Resume<'a>, &'a mut bool),
    Create(settings::Creation<'a>),
    Quota(watch::Sender<Option<Value>>),
    Providers(&'a providers::Edit, bool),
    Inspect(
        &'a Host,
        &'a Path,
        Option<(&'a Value, &'a mut SnapshotReply)>,
    ),
    Authenticate(
        &'a str,
        Option<&'a str>,
        Option<std::sync::Arc<elicitation::Attempt>>,
    ),
    Codefree(&'a codefree::Login, &'a str),
    Logout {
        native: bool,
    },
}

pub(super) fn attempt_id(attempt: &Value) -> Result<&str> {
    let s = attempt.as_str().ok_or(FAILED)?;
    let id = Uuid::parse_str(s).map_err(|_| FAILED)?;
    if id.get_version_num() != 4
        || id.get_variant() != uuid::Variant::RFC4122
        || id.to_string() != s
    {
        return Err(FAILED);
    }
    Ok(s)
}

fn authentication<'a>(catalog: &'a Catalog, engine: &str, p: &'a Value) -> Result<Action<'a>> {
    let method = p["methodId"]
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
        .ok_or(FAILED)?;
    if (method == "api-key" && !matches!(engine, "codex" | "claude"))
        || p.as_object().is_none_or(|m| {
            m.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "engine" | "credentials" | "attemptId" | "methodId"
                )
            })
        })
    {
        return Err(FAILED);
    }
    let attempt = p.get("attemptId").map(attempt_id).transpose()?;
    if engine == CODEFREE {
        if method != codefree::METHOD || p.get("credentials").is_some() {
            return Err(FAILED);
        }
        return Ok(Action::Codefree(&catalog.login, attempt.ok_or(FAILED)?));
    }
    let mut key = None;
    if let Some(credentials) = p.get("credentials") {
        // 私有 API Key 扩展仅按本机登记身份授权，不能信任对端自报的名称。
        if method != "api-key"
            || credentials
                .as_object()
                .is_none_or(|m| m.keys().any(|k| k != "apiKey"))
        {
            return Err(FAILED);
        }
        if let Some(value) = credentials.get("apiKey") {
            key = Some(
                value
                    .as_str()
                    .filter(|s| {
                        !s.is_empty()
                            && s.encode_utf16().count() <= 16384
                            && !s.contains(['\r', '\n', '\0'])
                    })
                    .ok_or(FAILED)?,
            );
        }
    }
    Ok(Action::Authenticate(
        method,
        key,
        attempt.map(|id| catalog.attempt(engine, id)),
    ))
}

pub(super) fn signed_out() -> Value {
    json!({"engine":CODEFREE,"protocolVersion":1,"agentInfo":{"name":"CodeFree O","version":""},
        "authStatus":{"kind":"none","label":"CodeFree O"},"authMethods":[{"id":"codefree-browser","name":"CodeFree O"}]})
}

fn antigravity(engine: &str, name: &str) -> bool {
    engine == "acp-antigravity-acp" && name == "Antigravity ACP Server"
}

fn steering(init: &InitializeResponse, engine: &str) -> Option<live::Steering> {
    let info = init.agent_info.as_ref()?;
    let version = semver::Version::parse(&info.version).ok()?;
    if !version.pre.is_empty() || !version.build.is_empty() {
        return None;
    }
    let release = (version.major, version.minor);
    // agy 1.5.0 起用同会话的第二个 prompt 引导。其他 Agent 可能另起回合，不能按 ACP 版本推断。
    if antigravity(engine, &info.name) && release >= (1, 5) {
        return Some(live::Steering::Antigravity);
    }
    let meta = init.meta.as_ref()?;
    let codex = info.name == "@agentclientprotocol/codex-acp" && release >= (2, 8);
    let codefree =
        engine == CODEFREE && info.name == "CodeFree O" && meta.get("codexly.dev/codefree")? == 1;
    ((codex || codefree) && meta.get("steering")?["supported"] == true)
        .then_some(live::Steering::Extension)
}

fn initialize_session(
    init: &InitializeResponse,
    engine: &str,
    shared: &live::SharedUpdates,
) -> Result<()> {
    let name = init.agent_info.as_ref().map_or(engine, |i| &i.name);
    let directories = init
        .agent_capabilities
        .session_capabilities
        .additional_directories
        .is_some();
    let label = init
        .agent_info
        .as_ref()
        .and_then(|i| i.title.as_deref())
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096)
        .unwrap_or(name);
    let mut updates = shared.lock().map_err(|_| FAILED)?;
    updates.agent_name = label.to_owned();
    updates.rewind.load = init.agent_capabilities.load_session;
    if let Some(meta) = init.meta.as_ref().and_then(|m| m.get("jetbrains")) {
        updates.goal.negotiate(meta);
        let air = &meta["air"];
        updates.rewind.air = matches!(engine, "codex" | "claude")
            && air["version"] == 1
            && air["capabilities"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == "sessionRewind"));
    }
    let _ = updates.state.capabilities.set(live::Capabilities {
        steering: steering(init, engine),
        // Codex 即便支持 close，恢复也需要重新启动 CLI 和加载模型。复用已有的有界空闲期，
        // 让首发到订阅之间的间隙和短时间切换不再重复恢复。发送前仍会核验绑定与配置。
        keep_detached: engine == "codex"
            || init.agent_capabilities.session_capabilities.close.is_none()
            || (!init.agent_capabilities.load_session
                && init
                    .agent_capabilities
                    .session_capabilities
                    .resume
                    .is_none()),
        load: init.agent_capabilities.load_session,
        image: init.agent_capabilities.prompt_capabilities.image,
        directories,
    });
    Ok(())
}

// 只有预览协议区分未登录。凭据缺失、握手未登录和授权提示应给两端相同的错误。
fn codefree_auth_error(action: &Action<'_>) -> &'static str {
    match action {
        Action::Settings(req) if req.method == "settings.preview" => codefree::AUTH_REQUIRED,
        _ => FAILED,
    }
}

// ACP v1 的 close 和 delete 都是幂等操作。仅这两类请求可将会话不存在视为成功，
// load/resume 仍须保留原始错误，以免把恢复失败当成一次新的绑定。
async fn finish_session<T>(
    response: impl Future<Output = std::result::Result<T, agent_client_protocol::Error>>,
    seconds: u64,
) -> Result<()> {
    match timeout(Duration::from_secs(seconds), response).await {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(error)) if error.code == agent_client_protocol::ErrorCode::RESOURCE_NOT_FOUND => {
            Ok(())
        }
        _ => Err(FAILED),
    }
}

pub(super) async fn close_session(
    cx: &ConnectionTo<Agent>,
    id: agent_client_protocol::v1::schema::SessionId,
) -> Result<()> {
    finish_session(
        cx.send_request(CloseSessionRequest::new(id)).block_task(),
        10,
    )
    .await
}

async fn exchange(
    cx: ConnectionTo<Agent>,
    engine: &str,
    action: Action<'_>,
    rx: watch::Receiver<identity::Status>,
    saved: &Value,
    native_model: Option<&str>,
) -> Result<Value> {
    static VERSION: OnceLock<Option<String>> = OnceLock::new();
    let version = VERSION.get_or_init(|| {
        let package: Value = serde_json::from_str(include_str!("../../../../package.json")).ok()?;
        Some(package["version"].as_str()?.to_owned())
    });
    let mut session = ClientSessionCapabilities::new().config_options(
        SessionConfigOptionsCapabilities::new().boolean(BooleanConfigOptionCapabilities::new()),
    );
    let dedicated = matches!(&action,Action::Create(r) if r.dedicated.is_some());
    let cursors = dedicated || matches!(action, Action::Pool(_));
    if cursors {
        session =
            session.cursors(agent_client_protocol::v1::schema::SessionCursorsCapabilities::new());
    }
    let projecting = cursors || matches!(action, Action::Load(..));
    if projecting {
        session = session
            .compaction(CompactionCapabilities::new())
            .notices(NoticeCapabilities::new());
    }
    let mut capabilities = ClientCapabilities::new().session(session);
    if projecting {
        capabilities = capabilities
            .plan(PlanCapabilities::new())
            .subagents(SubagentCapabilities::new());
    }
    if cursors || matches!(action, Action::Authenticate(_, _, Some(_))) {
        capabilities = capabilities.elicitation(
            ElicitationCapabilities::new()
                .form(ElicitationFormCapabilities::new())
                .url(ElicitationUrlCapabilities::new()),
        );
    }
    // Codex 和 Claude 在 v1 通过 AIR 协商回退，标准回退方法仅用于 v2。
    // Codex 还根据 AIR 选择子会话协议。冷回放必须与实时连接一致，否则会合并
    // 不同轮次的委派、改写子会话 ID，并把子回复作为会话消息再次投到主对话。
    let air = matches!(engine, "codex" | "claude");
    if (air && (cursors || matches!(action, Action::Resume(..))))
        || (engine == "codex" && matches!(action, Action::Load(..)))
    {
        capabilities = capabilities.meta(serde_json::Map::from_iter([(
            "jetbrains".into(),
            json!({"air":{"version":1,"capabilities":["sessionRewind"]}}),
        )]));
    }
    let request = InitializeRequest::new(ProtocolVersion::V1)
        .client_info(Implementation::new(
            "codexly",
            version.as_deref().ok_or(FAILED)?,
        ))
        .client_capabilities(capabilities);
    let init = timeout(
        Duration::from_secs(if matches!(action, Action::Codefree(..)) {
            135
        } else {
            30
        }),
        async {
            if cursors && !air {
                // Schema 1.26 移除了 v1 回退草案。旧 Agent 需看到该字段才会下发回退游标，
                // 仅补充这个握手字段，响应仍由 SDK 按 v1 校验。
                let mut message = request.to_untyped_message()?;
                message.params["clientCapabilities"]["session"]["rewind"] = json!({});
                let response = cx.send_request(message).block_task().await?;
                InitializeResponse::from_json(request.method(), response)
            } else {
                cx.send_request(request).block_task().await
            }
        },
    )
    .await
    .map_err(|_| FAILED)?
    .map_err(|_| FAILED)?;
    if init.protocol_version != ProtocolVersion::V1 {
        return Err(FAILED);
    }
    let name = init.agent_info.as_ref().map_or(engine, |v| &v.name);
    if name.is_empty() || name.len() > 4096 || name.chars().any(char::is_control) {
        return Err(FAILED);
    }
    let directories = init
        .agent_capabilities
        .session_capabilities
        .additional_directories
        .is_some();
    if let Action::Resume(req, _) = &action {
        initialize_session(&init, engine, &req.updates)?;
    }
    let codefree = engine == CODEFREE
        && init
            .meta
            .as_ref()
            .is_some_and(|m| m.get("codexly.dev/codefree") == Some(&json!(1)));
    let signed_in = init
        .meta
        .as_ref()
        .is_some_and(|m| m.get("codexly.dev/signedIn") == Some(&Value::Bool(true)));
    // 诊断只验证 initialize 响应，未登录不影响协议可用性。
    if codefree && !signed_in && !matches!(action, Action::Codefree(..) | Action::Doctor) {
        if matches!(action, Action::Logout { .. }) {
            return Ok(json!({}));
        }
        return match action {
            Action::Inspect(..) => Ok(signed_out()),
            _ => Err(codefree_auth_error(&action)),
        };
    }
    // 本地免审批策略只属于内置引擎。其他 Agent 自报同名不能启用该策略。
    let agy = antigravity(engine, name);
    let caps = &init.agent_capabilities;
    let restorable = caps.load_session || caps.session_capabilities.resume.is_some();
    let supported = caps.providers.is_some();
    let editing = match action {
        Action::Providers(edit, _) => Some(edit),
        _ => None,
    };
    let mut failed = false;
    if !matches!(action, Action::Doctor | Action::Codefree(..)) {
        let restored = timeout(
            Duration::from_secs(30),
            providers::restore(&cx, engine, saved, supported, editing),
        )
        .await
        .map_err(|_| FAILED)?;
        if restored.is_err() {
            // 保留可编辑的握手结果供用户修复路由，禁止以未恢复的身份启用或登录。
            if !supported || !matches!(action, Action::Inspect(..) | Action::Providers(..)) {
                return Err(FAILED);
            }
            failed = true;
        }
    }
    match action {
        Action::Rename(id, title) => {
            if caps.session_capabilities.title.is_none() {
                return Ok(json!(title));
            }
            let request = agent_client_protocol::v1::schema::SetSessionTitleRequest::new(
                id.to_owned(),
                title,
            );
            let stored = timeout(
                Duration::from_secs(5),
                cx.send_request(request).block_task(),
            )
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?;
            if stored.title.trim().is_empty() {
                return Err(FAILED);
            }
            Ok(json!(stored.title))
        }
        Action::Delete(id) => {
            if caps.session_capabilities.delete.is_some() {
                let request =
                    agent_client_protocol::v1::schema::DeleteSessionRequest::new(id.to_owned());
                finish_session(cx.send_request(request).block_task(), 5).await?;
            }
            Ok(Value::Null)
        }
        Action::Load(id, cwd, tx, replayable, roots, mismatch) => {
            *replayable = caps.load_session;
            if !caps.load_session {
                return Err(FAILED);
            }
            #[cfg(windows)]
            let cwd = dunce::simplified(cwd);
            let request = LoadSessionRequest::new(id.to_owned(), cwd).additional_directories(
                if directories {
                    settings::verified_roots(roots).await?
                } else {
                    Vec::new()
                },
            );
            // v1 以 load 响应划定回放终点，初始化和关闭期间的通知不属于历史。
            tx.send(ReplayEvent::Start).await.map_err(|_| FAILED)?;
            timeout(
                Duration::from_secs(120),
                cx.send_request(request).block_task(),
            )
            .await
            .map_err(|_| FAILED)?
            .map_err(|e| settings::restore_error(e, id, mismatch))?;
            tx.send(ReplayEvent::End).await.map_err(|_| FAILED)?;
            if caps.session_capabilities.close.is_some() {
                close_session(&cx, id.to_owned().into()).await?;
            }
            Ok(Value::Null)
        }
        Action::Create(mut request) => {
            if !directories {
                request.roots.clear();
            }
            // 在写入创建意图之前切到独占连接，不能关闭刚创建的唯一可用会话。
            if let Some(live) = &request.dedicated {
                initialize_session(&init, engine, &live.updates)?;
            } else if !restorable {
                return Err(FAILED);
            }
            settings::create(
                &cx,
                request,
                saved,
                native_model,
                codefree,
                caps.session_capabilities.close.is_some(),
                agy,
            )
            .await
        }
        Action::Pool(process) => process.serve(&cx, &init, native_model, codefree, agy).await,
        Action::Resume(mut request, replayable) => {
            if !directories {
                request.roots.clear();
            }
            *replayable = caps.load_session;
            if !restorable {
                return Err(FAILED);
            }
            settings::resume(
                &cx,
                request,
                native_model,
                codefree,
                caps.session_capabilities.resume.is_some(),
                caps.session_capabilities.close.is_some(),
                agy,
            )
            .await
        }
        Action::Import(host) => {
            if caps.session_capabilities.list.is_none() {
                return Err(FAILED);
            }
            history::import(host, &cx, engine, history::Trigger::Manual).await?;
            Ok(Value::Null)
        }
        Action::Settings(mut req) => {
            let host = req.host;
            let discover = caps.session_capabilities.list.is_some()
                && matches!(
                    req.method,
                    "settings.read" | "settings.write" | "agent.models" | "agent.legacyDefaults"
                );
            req.refresh_model = codefree;
            let page =
                settings::run(&cx, engine, req, saved, &caps.session_capabilities, agy).await?;
            if discover {
                history::import(host, &cx, engine, history::Trigger::Defaults).await?;
            }
            Ok(page)
        }
        Action::Quota(updates) => quota::read(&cx, engine, caps, updates).await,
        Action::Providers(edit, restart) => {
            if !supported {
                return Err(FAILED);
            }
            let restart = if edit.changed() { !restorable } else { restart };
            timeout(Duration::from_secs(30), providers::page(&cx, edit, restart))
                .await
                .map_err(|_| FAILED)?
        }
        // 诊断不请求身份、不创建会话，也不触发登录或模型调用。
        Action::Doctor => Ok(json!({"engine":engine,"name":name,"protocolVersion":1})),
        Action::Inspect(host, cwd, mut snapshot) => {
            if failed {
                let mut profile = identity::profile(engine, &init, None);
                profile["providerRestoreFailed"] = json!(true);
                return Ok(profile);
            }
            let mut status = identity::status(&cx, &init, rx).await;
            if status.is_none() && codefree && init.agent_capabilities.auth.status.is_none() {
                status = Some(json!({"kind":"account","label":"CodeFree O"}));
            }
            if status.is_none()
                && engine == "acp-antigravity-acp"
                && init.agent_capabilities.auth.status.is_none()
            {
                let close = init.agent_capabilities.session_capabilities.close.is_some();
                status = Some(
                    timeout(
                        Duration::from_secs(15),
                        identity::antigravity(
                            &cx,
                            host,
                            cwd,
                            close,
                            snapshot.as_mut().map(|(_, out)| (saved, &mut out.defaults)),
                        ),
                    )
                    .await
                    .map_err(|_| FAILED)??,
                );
            }
            let mut profile = identity::profile(engine, &init, status);
            if let Some(connection) = providers::connection(engine, saved) {
                profile["connection"] = connection
            }
            if let Some((record, reply)) = snapshot {
                let defaults = &mut reply.defaults;
                native::project(engine, record, &mut profile).await;
                if defaults.is_none() && has_connection(&profile) {
                    let page = settings::run(
                        &cx,
                        engine,
                        settings::Request::inspect(host, cwd, &mut None),
                        saved,
                        &caps.session_capabilities,
                        agy,
                    )
                    .await?;
                    if page.is_null() {
                        return Ok(profile);
                    }
                    *defaults = Some(page);
                }
                if defaults.is_some() && caps.session_capabilities.list.is_some() {
                    // 先交还设置结果，目录故障不能使可用的快照失败。探测进程由宿主继续驱动至导入结束。
                    reply.finish(Ok(profile))?;
                    let _ = history::import(host, &cx, engine, history::Trigger::Snapshot).await;
                    return Ok(Value::Null);
                }
            }
            Ok(profile)
        }
        Action::Codefree(..) => {
            // 旧适配器在握手内完成登录，新适配器必须显式调用原连接的认证方法。
            if codefree && !signed_in {
                cx.send_request(AuthenticateRequest::new(codefree::METHOD))
                    .block_task()
                    .await
                    .map_err(|_| FAILED)?;
            }
            Ok(json!({}))
        }
        Action::Authenticate(method, key, attempt) => {
            if !init
                .auth_methods
                .iter()
                .any(|m| matches!(m,AuthMethod::Agent(a) if a.id.0.as_ref()==method))
            {
                return Err(FAILED);
            }
            let mut request = AuthenticateRequest::new(method.to_owned());
            if let Some(key) = key {
                request = request.meta(serde_json::Map::from_iter([(
                    "api-key".into(),
                    json!({"apiKey":key}),
                )]));
            }
            // 先绑定 SDK 分配的真实 RPC ID，再发送认证。初始化、会话及其他请求不能借用此问卷。
            let request = cx.prepare_request(request);
            if let Some(attempt) = attempt {
                let label = init
                    .agent_info
                    .as_ref()
                    .and_then(|info| info.title.as_deref())
                    .filter(|t| !t.trim().is_empty())
                    .unwrap_or(name);
                attempt.bind(json!(request.id()), label)?;
            }
            timeout(Duration::from_secs(135), request.block_task())
                .await
                .map_err(|_| FAILED)?
                .map_err(|_| FAILED)?;
            Ok(json!({}))
        }
        Action::Logout { native } => {
            let application = native || providers::connection(engine, saved).is_some();
            if caps.auth.logout.is_none() {
                return if application {
                    Ok(json!({}))
                } else {
                    Err(FAILED)
                };
            }
            let status = identity::status(&cx, &init, rx).await;
            if !application && !codefree && status.is_none() {
                return Err(FAILED);
            }
            if codefree || status.is_some_and(|s| s["kind"] != "none") {
                timeout(
                    Duration::from_secs(15),
                    cx.send_request(LogoutRequest::new()).block_task(),
                )
                .await
                .map_err(|_| FAILED)?
                .map_err(|_| FAILED)?;
            }
            Ok(json!({}))
        }
    }
}

// 取消预取、握手失败和宿主 EOF 都可能直接丢弃连接。将进程和守卫一起交给回收任务，
// 先通过 stdin EOF 让适配器关闭原生服务，再由守卫限时终止进程树并等待子进程退出。
pub(super) struct AgentChild {
    process: Option<(tokio::process::Child, ProcessGuard)>,
    close_server: bool,
}

impl AgentChild {
    pub(super) fn child(&mut self) -> Result<&mut tokio::process::Child> {
        self.process.as_mut().map(|(child, _)| child).ok_or(FAILED)
    }

    fn reap(&mut self) -> Option<tokio::task::JoinHandle<()>> {
        let (mut child, guard) = self.process.take()?;
        Some(crate::REAPERS.spawn(async move {
            guard.shutdown(&mut child).await;
        }))
    }

    pub(super) async fn shutdown(mut self) {
        // 等待期间上层请求仍可能被取消，独立的回收任务必须继续执行。
        if let Some(job) = self.reap() {
            let _ = job.await;
        }
    }
}

impl Drop for AgentChild {
    fn drop(&mut self) {
        // 只有 CodeFree O 适配器需要通过 EOF 回收独立的 serve。其余 Agent
        // 取消时立即终止，避免卡住的握手或工具在请求取消后继续执行。
        if !self.close_server
            && let Some((child, _)) = &mut self.process
        {
            let _ = child.start_kill();
        }
        self.reap();
    }
}

// 原生额度命令与 ACP 进程共用启动环境、私有变量过滤及进程树回收策略。
pub(super) fn spawn(
    mut command: Command,
    record: &Value,
    cwd: &Path,
    paths: &[PathBuf],
    monitor: bool,
) -> Result<AgentChild> {
    command
        .current_dir(cwd)
        .env("PATH", env::join_paths(paths).map_err(|_| FAILED)?);
    if let Some(vars) = record["env"].as_object() {
        for (key, value) in vars {
            if value.is_null()
                && matches!(
                    key.as_str(),
                    "OPENAI_API_KEY" | "CODEX_API_KEY" | "CODEXLY_PROVIDER_TOKEN"
                )
            {
                command.env_remove(key);
            } else {
                command.env(key, value.as_str().ok_or(FAILED)?);
            }
        }
    }
    command
        .env_remove("CODEXLY_LAN_PASSWORD")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if monitor {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(true);
    let guard = ProcessGuard::configure(&mut command, |_, _| {}).map_err(|_| FAILED)?;
    let child = command.spawn().map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => "ACP_COMMAND_NOT_FOUND",
        io::ErrorKind::PermissionDenied => "ACP_COMMAND_DENIED",
        _ => FAILED,
    })?;
    let guard = guard.attach(&child).map_err(|_| FAILED)?;
    Ok(AgentChild {
        process: Some((child, guard)),
        close_server: record["engine"] == CODEFREE,
    })
}

pub(super) fn has_connection(profile: &Value) -> bool {
    profile.get("connection").is_some()
        || matches!(
            profile["authStatus"]["kind"].as_str(),
            Some("account" | "api_key" | "gateway" | "external")
        )
}

pub(super) async fn preview(
    host: &Host,
    launch_dir: &Path,
    engine: &str,
    record: &Value,
    cwd: &Path,
    saved: &Value,
    params: &Value,
) -> Result<Value> {
    let action = Action::Settings(settings::Request {
        generation: None,
        host,
        cwd,
        method: "settings.preview",
        params,
        patch: &mut None,
        native_model: if engine == CODEFREE {
            codefree_models::native_model(record, cwd).await?
        } else {
            None
        },
        refresh_model: false,
        commands: (params["includeCommands"] == true).then(|| watch::channel(HashMap::new()).0),
    });
    probe(engine, record, launch_dir, action, saved).await
}

struct SnapshotReply {
    tx: Option<tokio::sync::oneshot::Sender<Result<Value>>>,
    defaults: Option<Value>,
}

impl SnapshotReply {
    fn finish(&mut self, result: Result<Value>) -> Result<()> {
        let tx = self.tx.take().ok_or(FAILED)?;
        tx.send(result.map(|profile| {
            let mut page = json!({"profile":profile});
            if let Some(defaults) = self.defaults.take() {
                page["defaults"] = defaults;
            }
            page
        }))
        .map_err(|_| FAILED)
    }
}

pub(crate) struct SnapshotProbe {
    record: Value,
    saved: Value,
    reply: SnapshotReply,
    cancel: CancellationToken,
}

impl SnapshotProbe {
    pub(crate) async fn run(mut self, host: &Host) {
        let Some(engine) = self.record["engine"].as_str() else {
            return;
        };
        let Some(cwd) = host.agents.dir.parent() else {
            return;
        };
        let action = Action::Inspect(host, cwd, Some((&self.record, &mut self.reply)));
        let result = tokio::select! {
            biased;
            _=self.cancel.cancelled()=>return,
            result=probe(engine,&self.record,cwd,action,&self.saved)=>result,
        };
        if self.reply.tx.is_some() {
            let _ = self.reply.finish(result);
        }
    }
}

pub(super) async fn snapshot(host: &Host, record: Value, saved: Value) -> Result<Value> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let cancel = CancellationToken::new();
    let guard = cancel.clone().drop_guard();
    host.probes
        .try_send(SnapshotProbe {
            record,
            saved,
            reply: SnapshotReply {
                tx: Some(tx),
                defaults: None,
            },
            cancel,
        })
        .map_err(|_| FAILED)?;
    let result = rx.await.map_err(|_| FAILED)?;
    guard.disarm();
    result
}

// 临时配置的生命周期覆盖整个 ACP 进程，常驻连接和短连接走同一套释放逻辑。
async fn probe_session(
    engine: &str,
    record: &Value,
    cwd: &Path,
    action: Action<'_>,
    saved: &Value,
    target: Option<&str>,
) -> Result<Value> {
    let Some(target) = target else {
        return probe(engine, record, cwd, action, saved).await;
    };
    let route = native::resume_record(record, target).await?;
    let result = probe(engine, &route.record, cwd, action, saved).await;
    if let Some(home) = route.home {
        home.finish().await
    }
    result
}

async fn probe(
    engine: &str,
    record: &Value,
    cwd: &Path,
    action: Action<'_>,
    saved: &Value,
) -> Result<Value> {
    // 非交互式目录和预览操作不能触发浏览器授权。
    let requires_account = engine == CODEFREE
        && (matches!(
            action,
            Action::Import(_)
                | Action::Rename(..)
                | Action::Delete(_)
                | Action::Create(_)
                | Action::Resume(..)
                | Action::Pool(_)
                | Action::Load(..)
        ) || matches!(&action,Action::Settings(req) if req.method=="settings.preview" || req.generation.is_some()));
    let auth_error = codefree_auth_error(&action);
    if engine == CODEFREE
        && (requires_account || matches!(action, Action::Inspect(..)))
        && !tokio::fs::metadata(codefree_models::home(record)?.join(".local/share/codefree.json"))
            .await
            .is_ok_and(|m| m.is_file())
    {
        return if requires_account {
            Err(auth_error)
        } else {
            Ok(signed_out())
        };
    }
    let project_native = matches!(
        action,
        Action::Inspect(_, _, None) | Action::Providers(providers::Edit::List, _)
    );
    let paths = discovery::directories().await;
    let mut executable = record["command"].as_str().ok_or(FAILED)?.to_owned();
    let mut args: Vec<_> = record["args"]
        .as_array()
        .ok_or(FAILED)?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    if engine == "acp-antigravity-acp" {
        if legacy_antigravity(record) {
            executable = discovery::find(&["agy"], &paths)
                .ok_or("ACP_COMMAND_NOT_FOUND")?
                .0;
            args = vec!["acp"];
        } else if args.first() != Some(&"acp") {
            args = vec!["acp"];
        }
    }
    let mut command = Command::new(executable);
    command.args(args);
    let login = match &action {
        Action::Codefree(login, attempt) => Some((*login, *attempt)),
        _ => None,
    };
    let monitor = requires_account
        || login.is_some()
        || (engine == CODEFREE && matches!(action, Action::Inspect(..)));
    // 启动前按实际项目目录解析相对配置，损坏时不向旧供应商发起会话。
    let native_model = if engine == CODEFREE
        && matches!(
            action,
            Action::Create(_) | Action::Resume(..) | Action::Pool(_)
        ) {
        codefree_models::native_model(record, cwd).await?
    } else {
        None
    };
    let pooled = matches!(action, Action::Pool(_))
        || matches!(&action,Action::Create(r) if r.dedicated.is_some());
    let mut process = match spawn(command, record, cwd, &paths, monitor) {
        Ok(child) => child,
        Err(error) => {
            // 独占连接的创建者只等首发回执，不能让进程启动错误变成通道关闭。
            if let Action::Create(request) = action
                && let Some(live) = request.dedicated
            {
                let _ = live.reply.send(Err(error));
            }
            return Err(error);
        }
    };
    let child = process.child()?;
    // 仅在 SDK 传输边界限制行长。请求编号、响应路由和通知顺序全部由同一个 v1 客户端管理。
    let input = FramedRead::new(
        child.stdout.take().ok_or(FAILED)?,
        LinesCodec::new_with_max_length(8 * 1024 * 1024),
    )
    .map_err(io::Error::other);
    let writer = FramedWrite::new(child.stdin.take().ok_or(FAILED)?, LinesCodec::new());
    let output = SinkExt::<String>::sink_map_err(writer, io::Error::other);
    let (tx, rx) = watch::channel(identity::Status::default());
    let questions = match &action {
        Action::Authenticate(_, _, Some(a)) => Some(a.clone()),
        _ => None,
    };
    let updates = match &action {
        Action::Quota(tx) => Some(tx.clone()),
        _ => None,
    };
    let answer = match &action {
        Action::Settings(req) => req.generation.as_ref().map(|g| g.answer.clone()),
        _ => None,
    };
    let commands = match &action {
        Action::Settings(req) => req.commands.clone(),
        _ => None,
    };
    let fork = match &action {
        Action::Pool(process) => process.window.clone(),
        _ => None,
    };
    let replay = match &action {
        Action::Load(id, _, tx, ..) => Some((id.to_string(), tx.clone())),
        _ => None,
    };
    let opening = match &action {
        Action::Create(req) => Some(req.updates.clone()),
        Action::Pool(process) => Some(process.opening.clone()),
        _ => None,
    };
    let group = match &action {
        Action::Pool(process) => Some(process.group.clone()),
        _ => None,
    };
    let routes = match &action {
        Action::Pool(process) => process.routes(),
        Action::Create(req) => req
            .dedicated
            .as_ref()
            .map(|d| d.routes.clone())
            .unwrap_or_default(),
        Action::Resume(request, _) => {
            let routes = pool::Routes::default();
            routes.insert(request.id, &request.updates);
            routes
        }
        _ => pool::Routes::default(),
    };
    let permissions = routes.clone();
    let replay_children = std::sync::Arc::new(std::sync::Mutex::new(children::Children::default()));
    let opened = questions.clone();
    let client = Client
        .v1()
        .on_receive_request(
            async move |msg: UntypedMessage, reply, _cx| {
                let form = msg.method() == "elicitation/create" && questions.is_none();
                if msg.method() == "session/request_permission" || form {
                    // 只从当前连接已验证的会话树取归属和显示名，忽略请求中自报的身份。
                    let channel = msg.params()["sessionId"].as_str().and_then(|id| {
                        let (root, state, owners) = permissions.lookup(id)?;
                        let child = if id == root.as_ref() {
                            None
                        } else {
                            Some(owners.lock().ok()?.get(id)?)
                        };
                        let state = state.lock().ok()?;
                        let name = form.then(|| match &child {
                            Some(card) => card["title"].as_str().unwrap_or(id).to_owned(),
                            None => state.agent_name.clone(),
                        });
                        Some((state.channel()?, child, name, state.auto_approve))
                    });
                    if let Some((tx, child, name, auto_approve)) = channel {
                        let _ = tx
                            .send(PromptEvent::Interaction(
                                msg.params,
                                child,
                                name,
                                auto_approve,
                                Box::new(reply),
                            ))
                            .await;
                        return Ok(());
                    }
                    return reply.respond(if form {
                        json!({"action":"cancel"})
                    } else {
                        json!({"outcome":{"outcome":"cancelled"}})
                    });
                }
                if msg.method() != "elicitation/create" {
                    return reply
                        .respond_with_error(agent_client_protocol::Error::method_not_found());
                }
                match &questions {
                    Some(a) => a.create(msg.params(), reply),
                    None => reply.respond(json!({"action":"cancel"})),
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |mut msg: UntypedMessage, _cx| {
                match (msg.method(), &opened) {
                    ("elicitation/complete" | "$/cancel_request", Some(a)) => a.notification(&msg),
                    ("elicitation/complete", None) => {
                        let completion = routes.completion(msg.params());
                        if let Some((tx, view)) = completion {
                            let _ = tx.send(live::SessionEvent::UrlCompleted(view)).await;
                        }
                    }
                    ("$/cancel_request", None) => {
                        // SDK 已按请求编号标记取消。仅唤醒各会话检查自身的 responder。
                        for (_, state) in routes.active() {
                            let channel = state.lock().ok().and_then(|s| s.channel());
                            if let Some(tx) = channel {
                                let _ = tx.send(PromptEvent::Withdraw).await;
                            }
                        }
                    }
                    ("session/update", _) => {
                        if let Some(answer) = &answer {
                            if let Ok(mut a) = answer.lock() {
                                a.notify(msg.params());
                            }
                            return Ok(());
                        }
                        if let Some(tx) = &commands {
                            preview::notify(tx, msg.params());
                            return Ok(());
                        }
                        let Some(parent) = msg.params["sessionId"].as_str() else {
                            return Ok(());
                        };
                        let route = routes.lookup(parent);
                        let incoming = &msg.params["update"];
                        if let Some((id, window)) = &fork
                            && parent == id
                            && let Ok(mut state) = window.lock()
                            && let Some(cursors) = state.as_mut()
                        {
                            cursors.notify(incoming);
                        }
                        // new/fork 响应前只暂存可用于初始化的公告。未知会话的正文不能占用
                        // 公告名额，也无需为每个正文块重新序列化计算大小。
                        if route.is_none() && replay.is_none() {
                            if let Some(opening) = &opening
                                && !parent.is_empty()
                                && parent.len() <= 1024
                                && matches!(
                                    incoming["sessionUpdate"].as_str(),
                                    Some(
                                        "available_commands_update"
                                            | "config_option_update"
                                            | "current_mode_update"
                                            | "session_info_update"
                                    )
                                )
                                && let Ok(mut entries) = opening.lock()
                                && (entries.len() < 16 || entries.contains_key(parent))
                                && serde_json::to_vec(incoming).is_ok_and(|v| v.len() <= 256 * 1024)
                            {
                                entries
                                    .entry(parent.to_owned())
                                    .or_default()
                                    .notify(incoming);
                            }
                            return Ok(());
                        }
                        let announcement = matches!(
                            incoming["sessionUpdate"].as_str(),
                            Some("subagent_update" | "subagent_spawned" | "subagent_state_update")
                        );
                        // 仅为恢复配置而 load 时，历史消息、工具和子任务不能再次进入实时事件。
                        if let Some((root, state, tree)) = &route
                            && state.lock().is_ok_and(|s| s.loading)
                        {
                            if parent == root.as_ref()
                                && let Ok(mut state) = state.lock()
                            {
                                state.rewind.replay(incoming);
                                state.notify(incoming);
                            }
                            // load 中的公告仍登记归属，但历史工作状态不能当作实时活动或授权。
                            if announcement {
                                let mut announcement = incoming.clone();
                                announcement["sessionUpdate"] = json!("subagent_update");
                                if incoming["sessionUpdate"] != "subagent_update" {
                                    announcement["sessionId"] =
                                        incoming["subagentSessionId"].clone();
                                }
                                announcement["state"] = Value::Null;
                                if routes.child(tree, root, parent, &announcement).is_some()
                                    && let Ok(mut state) = state.lock()
                                {
                                    state.has_children = true;
                                }
                            }
                            return Ok(());
                        }
                        let children = route
                            .as_ref()
                            .map(|(_, _, tree)| tree)
                            .unwrap_or(&replay_children);
                        let config = route.as_ref().map(|(id, state, _)| (id.as_ref(), state));
                        if let Some(root) = config
                            .as_ref()
                            .map(|(id, _)| *id)
                            .or_else(|| replay.as_ref().map(|(id, _)| id.as_str()))
                            && (parent != root || announcement)
                        {
                            if let Some(card) = routes.child(children, root, parent, incoming) {
                                let idle = announcement
                                    && incoming.get("state").is_some()
                                    && card["state"] == "idle";
                                // 普通 idle 只说明前台工作已停止，不能撤销该子会话的其他待答请求。
                                let cancelled = idle
                                    && (incoming["state"]["stopReason"] == "cancelled"
                                        || incoming["state"] == "cancelled");
                                let mut flush = false;
                                if announcement && let Some((_, state)) = &config {
                                    let working =
                                        children.lock().map(|c| c.has_work()).unwrap_or(true);
                                    if let Ok(mut latest) = state.lock() {
                                        latest.has_children = true;
                                        latest.rewind.working = working;
                                        latest.publish_activity();
                                        flush = idle && !working;
                                    }
                                }
                                // 路由只借用通知来验证归属。媒体与工具正文直接移入队列，避免在热路径深拷贝。
                                let update = if announcement {
                                    Value::Null
                                } else {
                                    msg.params["update"].take()
                                };
                                if let Some((_, tx)) = &replay {
                                    let _ = tx.send(ReplayEvent::Child(card, update)).await;
                                } else if let Some((tx, background)) =
                                    config.as_ref().and_then(|(_, state)| {
                                        let state = state.lock().ok()?;
                                        Some((
                                            state.channel()?,
                                            state.output.is_none() && !state.goal.active(),
                                        ))
                                    })
                                {
                                    let _ =
                                        tx.send(PromptEvent::Child(card, update, cancelled)).await;
                                    if background && flush {
                                        let _ = tx.send(PromptEvent::Flush).await;
                                    }
                                }
                            }
                            return Ok(());
                        }
                        if let Some((_, update)) = &config {
                            // 不跨 await 持锁。容量一的通道让消费速度约束 Agent 的通知流。
                            if matches!(
                                incoming["sessionUpdate"].as_str(),
                                Some("cursor_update" | "session_rewound")
                            ) {
                                if let Ok(mut state) = update.lock()
                                    && let Some(anchor) = state.rewind.notify(incoming)
                                    && let Some(tx) = &state.rewound
                                {
                                    tx.send_replace(anchor);
                                }
                                return Ok(());
                            }
                            let (output, idle, flush) = update
                                .lock()
                                .map(|mut latest| {
                                    let active = latest.goal.active();
                                    latest.notify(incoming);
                                    if latest.output.is_some() {
                                        return (latest.output.clone(), None, None);
                                    }
                                    // 自主执行的根消息沿用后台段。用户回显可能包含应用指令，不能写进历史。
                                    let kind =
                                        incoming["sessionUpdate"].as_str().unwrap_or_default();
                                    if kind == "notice" {
                                        return (None, latest.events.clone(), None);
                                    }
                                    if active && !latest.goal.active() {
                                        return (None, None, latest.background.clone());
                                    }
                                    if (active || latest.has_children)
                                        && kind != "user_message_chunk"
                                        && children::content(kind)
                                    {
                                        return (latest.background.clone(), None, None);
                                    }
                                    (None, None, None)
                                })
                                .unwrap_or_default();
                            if let Some(tx) = output {
                                let _ = tx
                                    .send(PromptEvent::Update(msg.params["update"].take()))
                                    .await;
                            } else if let Some(tx) = idle {
                                let _ = tx
                                    .send(live::SessionEvent::Notice(msg.params["update"].take()))
                                    .await;
                            } else if let Some(tx) = flush
                                && children.lock().is_ok_and(|c| !c.has_work())
                            {
                                let _ = tx.send(PromptEvent::Flush).await;
                            }
                        } else if let Some((id, tx)) = &replay
                            && parent == id
                        {
                            // 有界队列让写盘速度限制回放速度，不在内存累积完整会话。
                            let _ = tx
                                .send(ReplayEvent::Update(msg.params["update"].take()))
                                .await;
                        }
                    }
                    ("quota/status_update", _) => {
                        if let Some(tx) = &updates
                            && tx.receiver_count() > 0
                            && let Some(view) = quota::notification(msg.params())
                        {
                            let _ = tx.send(Some(view));
                        }
                    }
                    ("auth/status_update" | "_auth/status_update", _) => {
                        tx.send_modify(|state| state.update(msg))
                    }
                    _ => (),
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(Lines::new(output, input), async move |cx| {
            Ok(exchange(cx, engine, action, rx, saved, native_model.as_deref()).await)
        });
    let stderr = child.stderr.take();
    // 空闲常驻连接可能只在等下一条宿主命令，Agent 退出后不能等到下次读写才发现断连。
    // 优先消费已就绪的 SDK 响应，短连接仍由 SDK 读完最后一帧。
    let exchange = async {
        tokio::select! {
            biased;
            result=client=>result.map_err(|_| FAILED)?,
            _=child.wait(),if pooled=>Err(FAILED),
        }
    };
    let result = if let Some(stderr) = stderr {
        tokio::select! {
            result=exchange=>result,
            result=codefree::monitor(stderr,login)=>if requires_account{Err(auth_error)}else{result},
            _=tokio::time::sleep(Duration::from_secs(135)), if login.is_some()=>Err(FAILED),
        }
    } else {
        exchange.await
    };
    if let Some(group) = group {
        group.begin_shutdown();
    }
    process.shutdown().await;
    let mut page = result?;
    if project_native {
        native::project(engine, record, &mut page).await;
    }
    Ok(page)
}

impl Catalog {
    fn blocked(&self, engine: &str, id: &str) -> bool {
        self.groups
            .borrow()
            .iter()
            .filter_map(|g| g.upgrade())
            .any(|group| group.blocks(engine, id))
    }

    // 同一 Agent 的登录、退出和身份探测串行，不阻塞其他 Agent，也不占用目录写锁。
    fn identity_gate(&self, engine: &str) -> std::sync::Arc<tokio::sync::RwLock<()>> {
        let mut locks = self.identity_locks.borrow_mut();
        locks.retain(|_, lock| lock.strong_count() != 0);
        let entry = locks.entry(engine.to_owned()).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let lock = std::sync::Arc::new(tokio::sync::RwLock::new(()));
            *entry = std::sync::Arc::downgrade(&lock);
            lock
        })
    }

    pub(super) async fn identity_lock(
        &self,
        engine: &str,
        cancel: &CancellationToken,
    ) -> Result<tokio::sync::OwnedRwLockWriteGuard<()>> {
        let lock = self.identity_gate(engine);
        tokio::select! {biased; _=cancel.cancelled()=>Err(FAILED),guard=lock.write_owned()=>Ok(guard)}
    }

    pub(super) async fn invalidate_snapshot(&self, engine: &str) -> Result<()> {
        let dir = self.dir.parent().ok_or(FAILED)?.join("settings-cache");
        match tokio::fs::symlink_metadata(&dir).await {
            Ok(meta) if meta.is_dir() => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            _ => return Err(FAILED),
        }
        match tokio::fs::remove_file(dir.join(format!("{engine}.json"))).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            _ => Err(FAILED),
        }
    }

    pub(super) async fn stored(&self, engine: &str) -> Result<Value> {
        let dir = self.dir.clone();
        let id = engine.to_owned();
        spawn_blocking(move || read(&dir, &id))
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)
    }

    // 只操作目录已绑定的会话 ID，不加载历史或初始化新会话。
    pub(crate) async fn manage_session(
        &self,
        host: &Host,
        task: &Value,
        edit: SessionEdit<'_>,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let id = task["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(FAILED)?;
        let action = match edit {
            SessionEdit::Rename(title) => Action::Rename(id, title),
            SessionEdit::Delete => Action::Delete(id),
        };
        let engine = task["provider"].as_str().ok_or(FAILED)?;
        let _guard = self.identity_lock(engine, cancel).await?;
        let cwd = self.dir.parent().ok_or(FAILED)?;
        let mut stored = self.stored(engine).await?;
        if stored["enabled"] != true {
            return Err(FAILED);
        }
        let record = self
            .launch_record(host, engine, &mut stored, cancel)
            .await?;
        let saved = providers::load(cwd, engine).await?;
        probe(engine, &record, cwd, action, &saved).await
    }

    /// 返回 Agent 响应。若本次创建或恢复了绑定，同时返回已核对的任务，供调用方在发送前复核。
    pub(crate) async fn restore_session(
        &self,
        host: &Host,
        task: &Value,
        key: &str,
        cwd: &Path,
        cancel: &CancellationToken,
        restore: Restore<'_>,
    ) -> Result<(Value, Option<Value>)> {
        let engine = task["provider"].as_str().ok_or(FAILED)?;
        let _foreground = self.foreground(engine);
        // 共享进程断流时，回合终态可能先于子进程退出到达。仅等待已在回收的
        // 进程交还该会话，不占用身份锁，也不等待仍在处理其他任务的隔离组。
        if let Some(id) = task["sessionId"].as_str() {
            let retiring = self
                .groups
                .borrow()
                .iter()
                .find_map(|weak| weak.upgrade()?.retiring_session(engine, id));
            if let Some(tx) = retiring {
                tokio::select! {
                    _ = cancel.cancelled() => return Err(FAILED),
                    _ = tx.closed() => (),
                }
            }
        }
        // 已绑定的 Codex 任务各自持有视图锁和历史租约。分支和回放只共享登录身份，
        // 不应在等待 Agent 响应时阻塞其他任务。登录、切换供应商和新建仍需独占身份。
        let (_shared, _exclusive);
        if engine == "codex" && task["sessionId"].is_string() {
            let gate = self.identity_gate(engine);
            _shared = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(FAILED),
                guard = gate.read_owned() => guard,
            };
        } else {
            _exclusive = self.identity_lock(engine, cancel).await?;
        }
        // 被取消但未确认停止的原生会话，必须等旧进程完全退出才能再次恢复。
        if let Some(id) = task["sessionId"].as_str()
            && self.blocked(engine, id)
        {
            return Err(FAILED);
        }
        let base = self.dir.parent().ok_or(FAILED)?;
        let previous = settings::initialization(base, key, task, cwd).await?;
        let (selected, overrides) = match &restore {
            Restore::Config {
                directories,
                overrides,
                ..
            } => (*directories, *overrides),
            Restore::Replay(_) | Restore::Fork { .. } => (None, [None; 2]),
        };
        let roots = settings::session_roots(cwd, previous.as_ref(), selected)?;
        let frozen = previous
            .as_ref()
            .filter(|v| v["phase"] == "pending")
            .map(|v| &v["settings"]);
        let unsent = previous
            .as_ref()
            .is_some_and(|r| r["firstPromptUnsent"] == true);
        // 空会话的 load 也可能报告丢失。替换完成前保留发送端，避免回放消费者误把断流当成取消。
        let replay_guard = match &restore {
            Restore::Replay(tx) if unsent => Some(tx.clone()),
            _ => None,
        };
        let resume_pending = replay_guard.is_some() && frozen.is_some();
        let restore = if resume_pending {
            if !crate::task::empty_for_rebind(base.join("history").join(key)).await {
                return Err(FAILED);
            }
            Restore::Config {
                overrides,
                directories: None,
                change: None,
                state: false,
                slot: None,
            }
        } else {
            restore
        };
        if task["sessionId"] == ""
            || (frozen.is_some() && matches!(restore, Restore::Replay(_) | Restore::Fork { .. }))
        {
            return Err(FAILED);
        }
        let mut stored = self.stored(engine).await?;
        if stored["enabled"] != true {
            return Err(FAILED);
        }
        let record = self
            .launch_record(host, engine, &mut stored, cancel)
            .await?;
        // 保持身份锁直至写入替换日志及目录，避免错误分类和重建使用不同的 Agent 路由。
        let create = async |task: &Value,
                            previous: Option<&Value>,
                            roots: Vec<PathBuf>,
                            change: Option<&Value>,
                            state: bool,
                            mut slot: Option<&mut Option<Live>>| {
            let (current, defaults, revision) = self.source_at(engine, Some(cwd)).await?;
            if current != stored {
                return Err(FAILED);
            }
            let saved = if let Some(old) = previous {
                if engine != "codex"
                    || task["status"] != "idle"
                    || old["firstPromptUnsent"] != true
                    || old["sessionId"] != task["sessionId"]
                    || !crate::task::empty_for_rebind(base.join("history").join(key)).await
                {
                    return Err(FAILED);
                }
                old["settings"].clone()
            } else {
                defaults
            };
            let observer = snapshot::Observer::new(host, engine, revision.clone());
            let (dir, lock, owner) = settings::claim_initialization(host, base, key).await?;
            let mut bound = None;
            // 首发直接在 session/new 所在连接上执行，保留初始化公告与已确认配置。
            // 独立历史修复没有常驻视图，只有这种情况才使用短连接。
            let result = if let Some(target) = slot.as_deref_mut() {
                let (reply, rx) = tokio::sync::oneshot::channel();
                let initial = live::Initial {
                    overrides: overrides.map(|v| v.cloned()),
                    previous: previous.cloned(),
                    task: task.clone(),
                    change: change.cloned(),
                    state,
                    cancel: cancel.clone(),
                    dir: dir.clone(),
                    key: key.to_owned(),
                    reply,
                };
                let binding = live::Binding {
                    route: None,
                    revision,
                    project: task["projectId"].as_str().unwrap_or("temporary").to_owned(),
                    task: task["id"].as_str().unwrap_or_default().to_owned(),
                    engine: engine.to_owned(),
                    id: String::new(),
                    cwd: cwd.to_owned(),
                    record: record.clone(),
                    saved: saved.clone(),
                };
                *target = Live::start(
                    host,
                    binding,
                    roots,
                    &None,
                    base.join("history").join(key),
                    Some(live::Startup::Create(Box::new(initial))),
                    None,
                )
                .await;
                rx.await
                    .unwrap_or(Err(FAILED))
                    .map(|(options, task, pending)| {
                        bound = Some((task, pending));
                        options
                    })
            } else {
                let action = Action::Create(settings::Creation {
                    dedicated: None,
                    overrides,
                    roots,
                    host,
                    task,
                    previous,
                    cwd,
                    dir: &dir,
                    key,
                    cancel,
                    change,
                    include_state: state,
                    updates: Default::default(),
                    bound: &mut bound,
                });
                probe(engine, &record, cwd, action, &saved).await
            };
            Catalog::release(host, &lock, &owner).await?;
            let options = result?;
            let (task, pending) = bound.ok_or(FAILED)?;
            let confirmed = options.get("configOptions").unwrap_or(&options);
            let stored = settings::save_configuration(
                host,
                base,
                key,
                &task,
                Some(pending),
                settings::Save::Config(confirmed),
                cancel,
            )
            .await?;
            if let Some(Some(live)) = slot {
                live.bind(task["sessionId"].as_str().ok_or(FAILED)?, stored);
            }
            if let Some(mut observer) = observer
                && let Some(options) = confirmed.as_array()
            {
                observer.observe(options, previous.is_none() && change.is_none());
            }
            Ok((options, Some(task)))
        };
        if task["sessionId"].is_null() && previous.is_none() {
            let Restore::Config {
                change,
                state,
                slot,
                ..
            } = restore
            else {
                return Err(FAILED);
            };
            let mut slot = slot;
            if let Some(slot) = slot.as_deref_mut() {
                Live::close(slot).await;
            }
            return create(task, None, roots, change, state, slot).await;
        }
        // 连接身份与模型缓存使用同一份启动前快照。独立回放只读取供应商配置。
        let (saved, revision) = if matches!(restore, Restore::Config { .. } | Restore::Fork { .. })
        {
            let (current, saved, revision) = self.source_at(engine, Some(cwd)).await?;
            if current != stored {
                return Err(FAILED);
            }
            (saved, Some(revision))
        } else {
            (providers::load(base, engine).await?, None)
        };
        let mut recovered = None;
        if let Some(old) = &previous
            && old["sessionId"] != task["sessionId"]
        {
            if !task["sessionId"].is_null()
                && !crate::task::empty_for_rebind(base.join("history").join(key)).await
            {
                return Err(FAILED);
            }
            recovered =
                Some(settings::recover_binding(host, base, key, task, cwd, old, cancel).await?);
        }
        let task = recovered.as_ref().unwrap_or(task);
        let id = task["sessionId"].as_str().ok_or(FAILED)?;
        let completing = frozen.is_some();
        let writing = matches!(
            restore,
            Restore::Config {
                change: Some(_),
                ..
            }
        );
        let retry = match &restore {
            Restore::Config { change, state, .. } if unsent => Some((*change, *state)),
            Restore::Replay(_) if unsent => Some((None, false)),
            _ => None,
        };
        let mut replayable = true;
        let mut restore = restore;
        let mut routed = None;
        // 仅在 load/resume 明确报告供应商不匹配时重试一次。此时尚未提交配置或消息。
        let result = loop {
            let mismatch = OnceLock::new();
            let action = match &mut restore {
                Restore::Fork {
                    point,
                    child,
                    dir,
                    slot,
                } => {
                    let (reply, rx) = tokio::sync::oneshot::channel();
                    let binding = live::Binding {
                        route: None,
                        revision: revision.ok_or(FAILED)?,
                        project: task["projectId"].as_str().unwrap_or("temporary").to_owned(),
                        task: child.to_string(),
                        engine: engine.to_owned(),
                        id: String::new(),
                        cwd: cwd.to_owned(),
                        record,
                        saved,
                    };
                    // Claude 复制的是会话记录，可能丢失当前模型。按依赖顺序传入已确认的选择，
                    // 让 Agent 决定是否接受；不复制权限模式或其他工具授权。
                    let mut initial = Vec::new();
                    if engine == "claude"
                        && let Some(saved) = &previous
                    {
                        for key in settings::CLAUDE_FORK_OPTIONS {
                            if let Some(value) = saved["configuration"][key].as_str() {
                                initial.push(InitialSessionConfigOption::new(
                                    key,
                                    SessionConfigOptionValue::value_id(value.to_owned()),
                                ));
                            }
                        }
                    }
                    let startup = live::Startup::Fork(Fork {
                        source: id.to_owned(),
                        point: point.take(),
                        initial,
                        reply,
                    });
                    let mut active = Live::start(
                        host,
                        binding,
                        roots,
                        &None,
                        dir.to_path_buf(),
                        Some(startup),
                        None,
                    )
                    .await
                    .ok_or(FAILED)?;
                    let (session, configuration) = tokio::select! {
                        _ = cancel.cancelled() => return Err(FAILED),
                        result = rx => result.map_err(|_| FAILED)?,
                    };
                    active.bind_fork(&session);
                    **slot = Some(active);
                    return Ok((Value::String(session), configuration));
                }
                Restore::Replay(tx) => Action::Load(
                    id,
                    cwd,
                    tx.clone(),
                    &mut replayable,
                    roots.clone(),
                    &mismatch,
                ),
                Restore::Config {
                    change,
                    state,
                    slot,
                    ..
                } => {
                    let (change, state) = (*change, *state);
                    let revision = revision.clone().ok_or(FAILED)?;
                    // pending 先用短连接完成初始化，落盘成功前不能发布可复用的会话。
                    if let Some(slot) = slot.as_deref_mut()
                        && completing
                    {
                        Live::close(slot).await;
                    }
                    if let Some(slot) = slot.as_deref_mut().filter(|_| !completing) {
                        let binding = live::Binding {
                            route: None,
                            revision: revision.clone(),
                            project: task["projectId"].as_str().unwrap_or("temporary").to_owned(),
                            task: task["id"].as_str().ok_or(FAILED)?.to_owned(),
                            engine: engine.to_owned(),
                            id: id.to_owned(),
                            cwd: cwd.to_owned(),
                            record: record.clone(),
                            saved: saved.clone(),
                        };
                        if !slot
                            .as_ref()
                            .is_some_and(|live| live.matches(&binding, &previous, &roots))
                        {
                            // 路由已变时不能关闭仍有子任务等待审批的连接，也不能转发新请求。
                            if slot.as_ref().is_some_and(|live| live.background.busy()) {
                                return Err(FAILED);
                            }
                            Live::close(slot).await;
                            if engine == "codex" && routed.is_none() {
                                native::isolated::prepare(&record, id).await;
                            }
                            *slot = Live::start(
                                host,
                                binding,
                                roots.clone(),
                                &previous,
                                base.join("history").join(key),
                                None,
                                routed.as_deref(),
                            )
                            .await;
                        }
                        if let Some(live) = slot {
                            let values = change.map(settings::change_values).transpose()?;
                            let response = live.request(values.as_ref(), state, cancel).await;
                            if engine == "codex"
                                && routed.is_none()
                                && response == Err(FAILED)
                                && let Some(target) = live.state.mismatch.get().cloned()
                                && !live.background.busy()
                                && !cancel.is_cancelled()
                            {
                                Live::close(slot).await;
                                routed = Some(target);
                                continue;
                            }
                            if routed.is_none()
                                && response == Err(settings::MISSING)
                                && retry.is_some()
                            {
                                Live::close(slot).await;
                                return create(
                                    task,
                                    previous.as_ref(),
                                    roots,
                                    change,
                                    state,
                                    Some(slot),
                                )
                                .await;
                            }
                            let options = match response {
                                Ok(options) => options,
                                Err(error) => {
                                    // 预留的连接槽不代表恢复成功，失败后下次读取必须重新确认写入权。
                                    if !live.background.busy() {
                                        Live::close(slot).await;
                                    }
                                    return Err(error);
                                }
                            };
                            if writing {
                                live.confirmed = Some(
                                    settings::save_configuration(
                                        host,
                                        base,
                                        key,
                                        task,
                                        previous,
                                        settings::Save::Config(
                                            options.get("configOptions").unwrap_or(&options),
                                        ),
                                        cancel,
                                    )
                                    .await?,
                                );
                            }
                            return Ok((options, recovered));
                        }
                    }
                    Action::Resume(
                        settings::Resume {
                            mismatch: &mismatch,
                            overrides,
                            roots: roots.clone(),
                            observer: snapshot::Observer::new(host, engine, revision),
                            updates: Default::default(),
                            include_state: state,
                            id,
                            cwd,
                            frozen,
                            values: previous.as_ref().and_then(|v| v.get("configuration")),
                            change,
                            live: None,
                        },
                        &mut replayable,
                    )
                }
            };
            if engine == "codex" && routed.is_none() {
                native::isolated::prepare(&record, id).await;
            }
            let result = tokio::select! {
                biased;
                _=cancel.cancelled()=>Err(FAILED),
                result=probe_session(engine,&record,cwd,action,&saved,routed.as_deref())=>result,
            };
            if engine == "codex"
                && routed.is_none()
                && result == Err(FAILED)
                && let Some(target) = mismatch.get()
                && !cancel.is_cancelled()
            {
                routed = Some(target.clone());
                continue;
            }
            break result;
        };
        // Agent 明确撤回 loadSession 时，即使恢复失败也要在释放缓存租约前撤销旧回收资格。
        if !replayable {
            crate::task::update_policy(base.join("history").join(key), false).await;
        }
        if routed.is_none()
            && result == Err(settings::MISSING)
            && let Some((change, state)) = retry
        {
            let roots = settings::session_roots(cwd, previous.as_ref(), selected)?;
            return create(task, previous.as_ref(), roots, change, state, None).await;
        }
        let options = result?;
        if writing || completing {
            let confirmed = options.get("configOptions").unwrap_or(&options);
            settings::save_configuration(
                host,
                base,
                key,
                task,
                previous,
                settings::Save::Config(confirmed),
                cancel,
            )
            .await?;
        }
        if resume_pending && recovered.is_none() {
            return Ok((options, Some(task.clone())));
        }
        Ok((options, recovered))
    }

    pub(super) async fn connected(
        &self,
        host: &Host,
        record: &Value,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        let engine = record["engine"].as_str().ok_or(FAILED)?;
        let cwd = self.dir.parent().ok_or(FAILED)?;
        let _guard = self.identity_lock(engine, cancel).await?;
        let saved = providers::load(cwd, engine).await?;
        let profile = tokio::select! {
            biased;
            _=cancel.cancelled()=>return Err(FAILED),
            result=probe(engine,record,cwd,Action::Inspect(host,cwd,None),&saved)=>result.map_err(|_|FAILED)?,
        };
        Ok(has_connection(&profile))
    }

    pub async fn identity(
        &self,
        host: &Host,
        method: &str,
        p: &Value,
        scope: &Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let engine = p["engine"]
            .as_str()
            .filter(|s| valid_agent_engine(s))
            .ok_or(FAILED)?;
        let cwd = self.dir.parent().ok_or(FAILED)?;
        if matches!(
            method,
            "settings.snapshot.read"
                | "settings.snapshot.refresh"
                | "settings.cache.read"
                | "settings.cache.refresh"
        ) {
            if p.as_object().is_none_or(|p| p.len() != 1) {
                return Err(FAILED);
            }
            return self.snapshot(host, engine, method, cancel).await;
        }
        if method == "catalog.import" && p.as_object().is_none_or(|p| p.len() != 1) {
            return Err(FAILED);
        }
        let is_settings = settings::validate(method, p)?;
        let workspace = if method == "settings.preview" {
            Some(tokio::select! {
                biased;
                _ = cancel.cancelled()=>return Err(FAILED),
                cwd = crate::task::authorized_directory(host,scope,None)=>cwd.ok_or(FAILED)?,
            })
        } else {
            None
        };
        if method == "agent.quota" {
            if p.as_object().is_none_or(|p| p.len() != 1) {
                return Err(FAILED);
            }
            if engine == "acp-antigravity-acp" {
                return Ok(quota::unavailable("UNSUPPORTED"));
            }
        }
        if engine == CODEFREE
            && let Some(workspace) = &workspace
            && p.get("change").is_none()
            && p["values"].as_object().is_some_and(|m| m.is_empty())
        {
            return self
                .codefree_preview(host, workspace, p["includeCommands"] == true, &cancel)
                .await;
        }
        self.cancel_config_probe(engine);
        let _guard = self.identity_lock(engine, &cancel).await?;
        let mut stored = self.stored(engine).await?;
        let setup = self.setup.borrow().get(engine) == Some(&stored);
        if stored["enabled"] != true
            && (method == "catalog.import"
                || workspace.is_some()
                || (stored["autoEnablePending"] != true && !setup))
        {
            return Err(FAILED);
        }
        let record = self
            .launch_record(host, engine, &mut stored, &cancel)
            .await?;
        if method == "agent.quota" {
            // 取消覆盖整个查询，不能在用户取消标准查询后再启动原生 CLI。
            let query = async {
                if engine != "acp-github-copilot-cli" {
                    let saved = providers::load(cwd, engine).await?;
                    let action = Action::Quota(watch::channel(None).0);
                    let result = probe(engine, &record, cwd, action, &saved).await;
                    if result.is_ok() || !matches!(engine, "codex" | "claude") {
                        return result;
                    }
                }
                if stored["enabled"] != true || cancel.is_cancelled() {
                    return Err(FAILED);
                }
                quota::cli::read(engine, &record, cwd).await
            };
            return tokio::select! {biased; _=cancel.cancelled()=>Err(FAILED), result=query=>result};
        }
        if is_settings {
            let dir = cwd.join("settings");
            let app = self.application.clone();
            let id = engine.to_owned();
            let saved = spawn_blocking(move || settings::read(&dir, &id, app.as_deref()))
                .await
                .map_err(|_| FAILED)??;
            if let Some(workspace) = workspace {
                // 普通设置连接仍从宿主目录启动，避免项目中的同名相对路径改变登记命令。只有会话使用授权工作树。
                let launch_dir = if engine == CODEFREE {
                    workspace.as_path()
                } else {
                    cwd
                };
                return tokio::select! {biased;
                    _=cancel.cancelled()=>Err(FAILED),
                    page=preview(host,launch_dir,engine,&record,&workspace,&saved,p)=>page,
                };
            }
            let mut patch = None;
            let action = Action::Settings(settings::Request {
                generation: None,
                host,
                cwd,
                method,
                params: p,
                patch: &mut patch,
                commands: None,
                native_model: None,
                refresh_model: false,
            });
            let page = tokio::select! {biased;
                _=cancel.cancelled()=>return Err(FAILED),
                result=probe(engine,&record,cwd,action,&saved)=>result?,
            };
            if let Some(patch) = patch {
                self.locked_write(
                    host,
                    engine,
                    Change::Defaults {
                        before: saved,
                        patch,
                        cancel,
                    },
                )
                .await?;
            }
            return Ok(page);
        }
        let saved = providers::load(cwd, engine).await?;
        let mut edit = None;
        let mut native_update = None;
        let action = match method {
            "providers.list" | "providers.set" | "providers.disable" => {
                let mut parsed = providers::Edit::parse(engine, method, p, &saved)?;
                native_update = native::prepare(engine, &record, &mut parsed).await?;
                edit = Some(parsed);
                Action::Providers(
                    edit.as_ref().ok_or(FAILED)?,
                    self.restart.borrow().contains(engine),
                )
            }
            "catalog.import" => Action::Import(host),
            "agent.inspect" => Action::Inspect(host, cwd, None),
            "agent.authenticate" => {
                let action = authentication(self, engine, p)?;
                if engine == "codex"
                    || (engine == "claude"
                        && !p["methodId"]
                            .as_str()
                            .is_some_and(|id| id.starts_with("gateway")))
                {
                    native_update = native::reset(engine, &record).await?;
                }
                action
            }
            "agent.logout" if p.as_object().is_some_and(|m| m.len() == 1) => {
                if matches!(engine, "codex" | "claude") {
                    native_update = native::reset(engine, &record).await?;
                }
                Action::Logout {
                    native: native_update.is_some(),
                }
            }
            _ => return Err(FAILED),
        };
        if matches!(
            method,
            "agent.authenticate" | "agent.logout" | "providers.set" | "providers.disable"
        ) {
            self.stop_sessions(engine);
        }
        let mut result = tokio::select! {
            biased;
            _=cancel.cancelled()=>Err(FAILED),
            result=probe(engine,&record,cwd,action,&saved)=>result,
        };
        if method == "agent.logout" && providers::connection(engine, &saved).is_some() {
            edit = Some(providers::Edit::Clear);
        }
        if let (Ok(page), Some(update)) = (&mut result, native_update) {
            self.locked_write(host, engine, Change::Native(update))
                .await?;
            if edit.is_some() {
                page["restartRequired"] = json!(false);
            }
            self.restart.borrow_mut().remove(engine);
            if method != "agent.logout" {
                edit = None;
            }
        }
        if let Ok(page) = &result
            && let Some(edit) = edit.filter(providers::Edit::changed)
        {
            let update = providers::Update {
                before: saved,
                edit,
            };
            self.locked_write(host, engine, Change::Routes(Box::new(update)))
                .await?;
            if page["restartRequired"] == true {
                self.restart.borrow_mut().insert(engine.to_owned());
            } else {
                self.restart.borrow_mut().remove(engine);
            }
        }
        // 已成功的登录和路由写入不能因清理失败被重试。登出可能部分生效，失败也要清理。
        if method == "agent.logout"
            || (matches!(
                method,
                "agent.authenticate" | "providers.set" | "providers.disable"
            ) && result.is_ok())
        {
            let cleared = self
                .locked_write(host, engine, Change::InvalidateSnapshot)
                .await;
            if method == "agent.logout" {
                cleared?
            }
        }
        result
    }
}

pub async fn doctor() -> Result<()> {
    let home = env::home_dir().ok_or(DOCTOR)?;
    let root = env::var_os("CODEXLY_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codexly"));
    if !root.is_absolute() {
        return Err(DOCTOR);
    }
    let dir = root.join("engines/acp/agents");
    let mut agents = Vec::new();
    for (engine, _) in CURATED {
        let record = read(&dir, engine).map_err(|_| DOCTOR)?;
        if record["enabled"] == true {
            agents.push(
                probe(engine, &record, &home, Action::Doctor, &Value::Null)
                    .await
                    .map_err(|_| DOCTOR)?,
            );
        }
    }
    println!(
        "{}",
        json!({"protocol":"codexly-acp-host/1","agents":agents})
    );
    Ok(())
}
