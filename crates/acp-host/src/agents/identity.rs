use super::*;
use agent_client_protocol::{
    Agent, UntypedMessage,
    v1::{
        ConnectionTo,
        schema::{AuthMethod, AuthStatusRequest, InitializeResponse, NewSessionRequest},
    },
};
use tokio::{
    sync::watch,
    time::{Duration, timeout},
};

fn text(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| s.encode_utf16().count() <= 512 && !s.chars().any(char::is_control))
}

fn standard(v: &Value) -> Option<Value> {
    match v["state"].as_str()? {
        "authenticated" => {
            let accounts = v["accounts"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            let active = accounts
                .iter()
                .find(|a| a["active"] == true)
                .or_else(|| accounts.iter().find(|a| a["active"].is_null()))
                .unwrap_or(&Value::Null);
            // Claude 将多种凭据统一标为 authenticated。只从当前账号提取展示字段，登录状态仍由 ACP 决定。
            let claude = &active["_meta"]["claudeCode"];
            let kind = claude["kind"]
                .as_str()
                .filter(|v| matches!(*v, "api_key" | "gateway" | "external"))
                .unwrap_or("account");
            let mut status =
                json!({"kind":kind,"label":text(&active["label"]).unwrap_or("已登录")});
            if let Some(detail) = text(&active["description"]).filter(|s| !s.is_empty()) {
                status["detail"] = json!(detail);
            }
            account(&mut status, active, &["email", "organization"]);
            if claude["kind"] == "account" {
                account(&mut status, claude, &["plan"]);
            }
            Some(status)
        }
        "unauthenticated" => Some(json!({"kind":"none","label":"未登录"})),
        "not_required" => Some(json!({"kind":"external","label":"无需登录"})),
        _ => None,
    }
}

fn account(status: &mut Value, source: &Value, keys: &[&str]) {
    for &key in keys {
        if let Some(value) = text(&source[key]).filter(|s| !s.is_empty()) {
            status["account"][key] = json!(value);
        }
    }
}

fn extension(v: &Value) -> Option<Value> {
    let src = &v["authStatus"];
    let kind = src["kind"].as_str()?;
    if !matches!(
        kind,
        "account" | "api_key" | "gateway" | "external" | "none"
    ) {
        return None;
    }
    let label = text(&src["label"])?;
    let mut status = json!({"kind":kind,"label":label});
    if let Some(detail) = text(&src["detail"]).filter(|s| !s.is_empty()) {
        status["detail"] = json!(detail);
    }
    account(
        &mut status,
        &src["account"],
        &["email", "organization", "plan"],
    );
    Some(status)
}

#[derive(Default)]
pub(super) struct Status {
    received: bool,
    current: Option<Value>,
    legacy: Option<Value>,
}
impl Status {
    pub fn update(&mut self, msg: UntypedMessage) {
        // 标准通知是完整快照，未知状态也会撤销之前的登录结果。扩展仅保留允许显示的字段。
        match msg.method() {
            "auth/status_update" => {
                self.received = true;
                self.current = standard(msg.params());
            }
            "_auth/status_update" => {
                if let Some(status) = extension(msg.params()) {
                    self.legacy = Some(status);
                }
            }
            _ => {}
        }
    }
}

pub(super) async fn status(
    cx: &ConnectionTo<Agent>,
    init: &InitializeResponse,
    mut rx: watch::Receiver<Status>,
) -> Option<Value> {
    let supported = init.agent_capabilities.auth.status.is_some();
    let legacy = init
        .agent_capabilities
        .meta
        .as_ref()
        .is_some_and(|m| m.get("authStatus").is_some_and(|v| !v.is_null()));
    let mut answered = false;
    let wait = async {
        if supported && !rx.borrow().received {
            let result = cx.send_request(AuthStatusRequest::new()).block_task().await;
            // 查询发出后到达的推送优先，不能被较早生成的查询结果覆盖。
            if !rx.borrow().received {
                let Ok(data) = result else {
                    return rx.borrow().legacy.clone();
                };
                // 标准响应明确为 unknown 时只能等新通知，超时也不能恢复旧扩展中的账号。
                answered = true;
                if let Some(value) = standard(&serde_json::to_value(data).ok()?) {
                    return Some(value);
                }
            }
        }
        loop {
            {
                let state = rx.borrow_and_update();
                if supported {
                    if state.current.is_some() {
                        return state.current.clone();
                    }
                } else if !legacy || state.legacy.is_some() {
                    return state.legacy.clone();
                }
            }
            rx.changed().await.ok()?;
        }
    };
    timeout(Duration::from_millis(5500), wait)
        .await
        .unwrap_or_else(|_| {
            let state = rx.borrow();
            if supported && (answered || state.received) {
                state.current.clone()
            } else {
                state.legacy.clone()
            }
        })
}

// agy 未登录也能握手。将探测用的临时会话登记为后台，避免出现在用户历史中。
pub(super) async fn antigravity(
    cx: &ConnectionTo<Agent>,
    host: &Host,
    cwd: &Path,
    close: bool,
    snapshot: Option<(&Value, &mut Option<Value>)>,
) -> Result<Value> {
    let session = match cx
        .send_request(NewSessionRequest::new(cwd))
        .block_task()
        .await
    {
        Ok(session) => session,
        Err(e) if e.code == agent_client_protocol::ErrorCode::AUTH_REQUIRED => {
            return Ok(json!({"kind":"none","label":"Google Antigravity"}));
        }
        Err(_) => return Err(FAILED),
    };
    let tier = session
        .meta
        .as_ref()
        .and_then(|m| m.get("antigravity"))
        // agy 以对象返回订阅信息。只读取档位标识，不把升级链接等账号元数据传给客户端。
        .and_then(|v| text(&v["tier"]["id"]))
        .is_some_and(|id| !id.trim().is_empty());
    if let Some((saved, defaults)) = snapshot {
        // 身份探测已打开会话，直接从该会话读取默认值，避免产生第二条历史记录。
        *defaults = Some(
            settings::from_session(
                cx,
                "acp-antigravity-acp",
                settings::Request::inspect(host, cwd, &mut None),
                saved,
                close,
                true,
                session,
            )
            .await?,
        );
    } else {
        let registered = host
            .call(
                "acp.session.background",
                json!({"engine":"acp-antigravity-acp","sessionId":session.session_id}),
            )
            .await;
        if close {
            connection::close_session(cx, session.session_id).await?;
        }
        registered.ok_or(FAILED)?;
    }
    let kind = if tier { "account" } else { "external" };
    Ok(json!({"kind":kind,"label":"Google Antigravity"}))
}

pub(super) fn profile(engine: &str, init: &InitializeResponse, status: Option<Value>) -> Value {
    let mut info = json!({"name":engine,"version":"unknown"});
    if let Some(agent) = &init.agent_info {
        info = json!({"name":agent.name,"version":agent.version});
        if let Some(title) = &agent.title {
            info["title"] = json!(title);
        }
    }
    let mut methods = Vec::new();
    for method in &init.auth_methods {
        let (id, name, description, terminal) = match method {
            AuthMethod::Agent(m) => (&m.id, &m.name, &m.description, false),
            AuthMethod::Terminal(m) => (&m.id, &m.name, &m.description, true),
            _ => continue,
        };
        if id.0.as_ref() == "api-key" && !matches!(engine, "codex" | "claude") {
            continue;
        }
        let mut item = json!({"id":id,"name":name});
        if let Some(description) = description {
            item["description"] = json!(description);
        }
        if terminal {
            item["type"] = json!("terminal");
        }
        methods.push(item);
    }
    if engine == "acp-codefree-o" {
        methods = vec![json!({"id":"codefree-browser","name":"CodeFree O"})];
    }
    let mut result =
        json!({"engine":engine,"protocolVersion":1,"agentInfo":info,"authMethods":methods});
    if let Some(status) = status {
        result["authStatus"] = status;
    }
    if init.agent_capabilities.providers.is_some() {
        result["providerConfiguration"] = json!(true);
    }
    result
}
