use super::*;
use agent_client_protocol::{
    Agent, Client, Lines, UntypedMessage,
    schema::ProtocolVersion,
    v1::{
        ConnectionTo,
        schema::{
            AuthMethod, AuthenticateRequest, BooleanConfigOptionCapabilities, ClientCapabilities,
            ClientSessionCapabilities, ElicitationCapabilities, ElicitationFormCapabilities,
            ElicitationUrlCapabilities, Implementation, InitializeRequest, LogoutRequest,
            SessionConfigOptionsCapabilities,
        },
    },
};
use codexly_service::acp_process::ProcessGuard;
use futures_util::{SinkExt, TryStreamExt};
use std::{env, process::Stdio, time::Duration};
use tokio::{process::Command, sync::watch, time::timeout};
use tokio_util::codec::{FramedRead, FramedWrite, LinesCodec};

const DOCTOR: &str = "ACP_HOST_DOCTOR_FAILED";
use codefree::ENGINE as CODEFREE;

enum Action<'a> {
    Doctor,
    Providers(&'a providers::Edit, bool),
    Inspect(&'a Host, &'a Path),
    Authenticate(
        &'a str,
        Option<&'a str>,
        Option<std::sync::Arc<elicitation::Attempt>>,
    ),
    Codefree(&'a codefree::Login, &'a str),
    Logout,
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

async fn exchange(
    cx: ConnectionTo<Agent>,
    engine: &str,
    action: Action<'_>,
    rx: watch::Receiver<identity::Status>,
    saved: &Value,
) -> Result<Value> {
    let package: Value =
        serde_json::from_str(include_str!("../../../../package.json")).map_err(|_| FAILED)?;
    let mut capabilities =
        ClientCapabilities::new().session(ClientSessionCapabilities::new().config_options(
            SessionConfigOptionsCapabilities::new().boolean(BooleanConfigOptionCapabilities::new()),
        ));
    if matches!(action, Action::Authenticate(_, _, Some(_))) {
        capabilities = capabilities.elicitation(
            ElicitationCapabilities::new()
                .form(ElicitationFormCapabilities::new())
                .url(ElicitationUrlCapabilities::new()),
        );
    }
    let request = InitializeRequest::new(ProtocolVersion::V1)
        .client_info(Implementation::new(
            "codexly",
            package["version"].as_str().ok_or(FAILED)?,
        ))
        .client_capabilities(capabilities);
    let init = timeout(
        Duration::from_secs(if matches!(action, Action::Codefree(..)) {
            135
        } else {
            30
        }),
        cx.send_request(request).block_task(),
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
    let codefree = engine == CODEFREE
        && init
            .meta
            .as_ref()
            .is_some_and(|m| m.get("codexly.dev/codefree") == Some(&json!(1)));
    let signed_in = init
        .meta
        .as_ref()
        .is_some_and(|m| m.get("codexly.dev/signedIn") == Some(&Value::Bool(true)));
    if codefree && !signed_in && !matches!(action, Action::Codefree(..)) {
        if matches!(action, Action::Logout) {
            return Ok(json!({}));
        }
        return if matches!(action, Action::Inspect(..)) {
            Ok(signed_out())
        } else {
            Err(FAILED)
        };
    }
    let caps = &init.agent_capabilities;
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
        Action::Providers(edit, restart) => {
            if !supported {
                return Err(FAILED);
            }
            let restart = if edit.changed() {
                !caps.load_session && caps.session_capabilities.resume.is_none()
            } else {
                restart
            };
            timeout(Duration::from_secs(30), providers::page(&cx, edit, restart))
                .await
                .map_err(|_| FAILED)?
        }
        // 诊断不请求身份、不创建会话，也不触发登录或模型调用。
        Action::Doctor => Ok(json!({"engine":engine,"name":name,"protocolVersion":1})),
        Action::Inspect(host, cwd) => {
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
                        identity::antigravity(&cx, host, cwd, close),
                    )
                    .await
                    .map_err(|_| FAILED)??,
                );
            }
            let mut profile = identity::profile(engine, &init, status);
            if let Some(connection) = providers::connection(engine, saved) {
                profile["connection"] = connection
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
        Action::Logout => {
            let application = providers::connection(engine, saved).is_some();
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

async fn probe(
    engine: &str,
    record: &Value,
    cwd: &Path,
    action: Action<'_>,
    saved: &Value,
) -> Result<Value> {
    if engine == CODEFREE && matches!(action, Action::Inspect(..)) {
        let home = record["env"]["OPENCODE_TEST_HOME"]
            .as_str()
            .map(PathBuf::from)
            .or_else(|| env::var_os("OPENCODE_TEST_HOME").map(PathBuf::from))
            .or_else(env::home_dir)
            .ok_or(FAILED)?;
        if !tokio::fs::metadata(home.join(".codefree-o/.local/share/codefree.json"))
            .await
            .is_ok_and(|m| m.is_file())
        {
            return Ok(signed_out());
        }
    }
    let project_native = matches!(
        action,
        Action::Inspect(..) | Action::Providers(providers::Edit::List, _)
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
    command
        .args(args)
        .current_dir(cwd)
        .env("PATH", env::join_paths(paths).map_err(|_| FAILED)?);
    if let Some(vars) = record["env"].as_object() {
        for (key, value) in vars {
            command.env(key, value.as_str().ok_or(FAILED)?);
        }
    }
    let login = match &action {
        Action::Codefree(login, attempt) => Some((*login, *attempt)),
        _ => None,
    };
    let monitor = login.is_some() || (engine == CODEFREE && matches!(action, Action::Inspect(..)));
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
    let mut child = command.spawn().map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => "ACP_COMMAND_NOT_FOUND",
        io::ErrorKind::PermissionDenied => "ACP_COMMAND_DENIED",
        _ => FAILED,
    })?;
    let guard = guard.attach(&child).map_err(|_| FAILED)?;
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
    let opened = questions.clone();
    let client = Client
        .v1()
        .on_receive_request(
            async move |msg: UntypedMessage, reply, _cx| {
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
            async move |msg: UntypedMessage, _cx| {
                match (msg.method(), &opened) {
                    ("elicitation/complete" | "$/cancel_request", Some(a)) => a.notification(&msg),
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
            Ok(exchange(cx, engine, action, rx, saved).await)
        });
    let exchange = async { client.await.map_err(|_| FAILED)? };
    let result = if let Some(stderr) = child.stderr.take() {
        tokio::select! {
            result=exchange=>result,
            result=codefree::monitor(stderr,login)=>result,
            _=tokio::time::sleep(Duration::from_secs(135)), if login.is_some()=>Err(FAILED),
        }
    } else {
        exchange.await
    };
    guard.shutdown(&mut child).await;
    let mut page = result?;
    if project_native {
        native::project(engine, record, &mut page).await;
    }
    Ok(page)
}

impl Catalog {
    // 同一 Agent 的登录、退出和身份探测串行，不阻塞其他 Agent，也不占用目录写锁。
    async fn identity_lock(
        &self,
        engine: &str,
        cancel: &CancellationToken,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>> {
        let lock = {
            let mut locks = self.identity_locks.borrow_mut();
            locks.retain(|_, lock| lock.strong_count() != 0);
            let entry = locks.entry(engine.to_owned()).or_default();
            entry.upgrade().unwrap_or_else(|| {
                let lock = std::sync::Arc::new(Mutex::new(()));
                *entry = std::sync::Arc::downgrade(&lock);
                lock
            })
        };
        tokio::select! {biased; _=cancel.cancelled()=>Err(FAILED),guard=lock.lock_owned()=>Ok(guard)}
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
            result=probe(engine,record,cwd,Action::Inspect(host,cwd),&saved)=>result.map_err(|_|FAILED)?,
        };
        Ok(profile.get("connection").is_some()
            || matches!(
                profile["authStatus"]["kind"].as_str(),
                Some("account" | "api_key" | "gateway" | "external")
            ))
    }

    pub async fn identity(
        &self,
        host: &Host,
        method: &str,
        p: &Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let engine = p["engine"]
            .as_str()
            .filter(|s| valid_agent_engine(s))
            .ok_or(FAILED)?;
        let cwd = self.dir.parent().ok_or(FAILED)?;
        let _guard = self.identity_lock(engine, &cancel).await?;
        let stored = self.stored(engine).await?;
        let setup = self.setup.borrow().get(engine) == Some(&stored);
        let record = release::active(stored, self.selected.get(engine).map(AsRef::as_ref));
        if record["enabled"] != true && record["autoEnablePending"] != true && !setup {
            return Err(FAILED);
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
            "agent.inspect" => Action::Inspect(host, cwd),
            "agent.authenticate" => authentication(self, engine, p)?,
            "agent.logout" if p.as_object().is_some_and(|m| m.len() == 1) => Action::Logout,
            _ => return Err(FAILED),
        };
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
            page["restartRequired"] = json!(false);
            self.restart.borrow_mut().remove(engine);
        } else if let Ok(page) = &result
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
