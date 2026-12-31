//! Codex 账户和供应商只使用 CLI 的当前身份。对外沿用已有的设置数据结构。
pub(super) mod replay;
pub(super) mod subagents;
use super::*;
use codex::Client;
use tokio::sync::mpsc;

// 冷读与恢复共用错误语义。把占用误判为缺失会触发未发送任务重新绑定，必须核对错误中的线程 ID。
pub(super) fn thread_error(error: &Value, thread: &str) -> &'static str {
    let message = error["message"].as_str().unwrap_or_default();
    let data = &error["data"];
    if error["code"] == -32600 && data.get("threadId").is_none_or(|v| v == thread) {
        if message == format!("thread {thread} already has an active writer")
            || (data["reason"] == "thread_active_writer" && data["threadId"] == thread)
        {
            return EXTERNAL_WRITER;
        }
        if message == format!("no rollout found for thread id {thread}")
            || message == format!("thread not found: {thread}")
            || message == format!("thread not loaded: {thread}")
        {
            return settings::MISSING;
        }
    }
    FAILED
}

pub(super) async fn exchange(
    child: &mut tokio::process::Child,
    record: &Value,
    action: Action<'_>,
    saved: &Value,
) -> Result<Value> {
    if matches!(
        action,
        Action::Pool(..) | Action::Create(_) | Action::Resume(..)
    ) {
        return pool::direct::run(child, record, action, saved).await;
    }
    // 登录回执可以早于 start 响应，先启动接收再发送请求，严格按 loginId 筛选。
    let generating = matches!(&action,Action::Settings(req) if req.generation.is_some());
    let limit = if matches!(action, Action::Load(..)) {
        64 * 1024 * 1024
    } else {
        8 * 1024 * 1024
    };
    let (tx, mut events) = mpsc::channel(16);
    let client = timeout(
        Duration::from_secs(30),
        Client::connect(child, limit, move |mut frame, _| {
            if frame.get("id").is_some() {
                return Err(FAILED);
            }
            if generating
                && (frame["method"] == "turn/completed"
                    || (frame["method"] == "item/completed"
                        && frame["params"]["item"]["type"] == "agentMessage"))
            {
                tx.try_send(frame).map_err(|_| FAILED)?;
            } else if !generating && frame["method"] == "account/login/completed" {
                tx.try_send(frame["params"].take()).map_err(|_| FAILED)?;
            }
            Ok(())
        }),
    )
    .await
    .map_err(|_| FAILED)??;
    match action {
        Action::Doctor => {
            Ok(json!({"engine":"codex","name":"Codex","appServerVersion":client.version}))
        }
        Action::Load(id, _, tx, replayable, roots) => {
            *replayable = true;
            settings::verified_roots(roots).await?;
            replay::load(&client, id, tx).await
        }
        Action::Import(host) => {
            history::threads(host, &client, history::Trigger::Manual).await?;
            Ok(Value::Null)
        }
        Action::Rename(id, title) => {
            client
                .request("thread/name/set", json!({"threadId":id,"name":title}))
                .await?;
            Ok(json!(title))
        }
        Action::Delete(id) => {
            // 与既有删除语义一致，归档后仍可在 Codex 中恢复。
            client
                .request("thread/archive", json!({"threadId":id}))
                .await?;
            Ok(Value::Null)
        }
        Action::Settings(mut req) => {
            if let Some(job) = req.generation.take() {
                let cwd = req.cwd;
                let page = settings::app_server::run(&client, req, saved).await?;
                return job
                    .generate(&client, cwd, &page["values"], &mut events)
                    .await;
            }
            let host = req.host;
            let discover = matches!(
                req.method,
                "settings.read" | "settings.write" | "agent.models" | "agent.legacyDefaults"
            );
            let page = settings::app_server::run(&client, req, saved).await?;
            if discover {
                history::threads(host, &client, history::Trigger::Defaults).await?;
            }
            Ok(page)
        }
        Action::Inspect(host, cwd, snapshot) => {
            let mut page = profile(&client, record).await?;
            native::project("codex", record, &mut page).await;
            if let Some((_, reply)) = snapshot
                && has_connection(&page)
            {
                // 账号查询成功时保留已核实的身份。模型目录暂不可用时不能缓存不完整的默认值。
                let mut patch = None;
                let req = settings::Request::inspect(host, cwd, &mut patch);
                if let Ok(defaults) = settings::app_server::run(&client, req, saved).await {
                    reply.defaults = Some(defaults);
                    reply.finish(Ok(page))?;
                    let _ = history::threads(host, &client, history::Trigger::Snapshot).await;
                    return Ok(Value::Null);
                }
            }
            Ok(page)
        }
        Action::Authenticate(method, key, attempt) => {
            timeout(
                Duration::from_secs(135),
                authenticate(
                    &client,
                    record,
                    method,
                    key,
                    attempt.as_deref(),
                    &mut events,
                ),
            )
            .await
            .map_err(|_| FAILED)??;
            Ok(json!({}))
        }
        Action::Logout { native } => {
            let account = client
                .request("account/read", json!({"refreshToken":false}))
                .await;
            match account {
                Ok(response) if response["account"].is_object() => {
                    client.request("account/logout", Value::Null).await?;
                }
                Ok(response) if response.get("account") == Some(&Value::Null) => (),
                _ if native => (),
                _ => return Err(FAILED),
            }
            Ok(json!({}))
        }
        Action::Providers(edit, _) => {
            let current = match edit {
                providers::Edit::Set(c) => json!({"baseUrl":c["baseUrl"],"apiType":c["apiType"]}),
                providers::Edit::Disable(_) | providers::Edit::List => Value::Null,
                providers::Edit::Clear => return Err(FAILED),
            };
            let mut page = json!({"providers":[{"providerId":"openai","supported":["openai"],"required":false,"current":current}],"restartRequired":false});
            if matches!(edit, providers::Edit::List) {
                native::project("codex", record, &mut page).await;
            }
            Ok(page)
        }
        _ => Err(FAILED),
    }
}

fn display(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| {
        !s.is_empty() && s.encode_utf16().count() <= 512 && !s.chars().any(char::is_control)
    })
}

async fn profile(client: &Client, record: &Value) -> Result<Value> {
    let response = client
        .request("account/read", json!({"refreshToken":false}))
        .await?;
    let account = response.get("account").ok_or(FAILED)?;
    let status = match account["type"].as_str() {
        Some("chatgpt") => {
            let mut value = json!({"kind":"account","label":"ChatGPT"});
            for (from, to) in [
                ("email", "email"),
                ("workspaceName", "organization"),
                ("planType", "plan"),
            ] {
                if let Some(text) = display(&account[from]) {
                    value["account"][to] = json!(text)
                }
            }
            value
        }
        Some("apiKey") => json!({"kind":"api_key","label":"API Key"}),
        Some("amazonBedrock" | "gcp") => json!({"kind":"external","label":"Codex"}),
        None if account.is_null() => json!({"kind":"none","label":"未登录"}),
        _ => return Err(FAILED),
    };
    let mut methods = vec![json!({"id":"api-key","name":"API Key"})];
    if native::variable(record, "NO_BROWSER").is_none() {
        methods.push(json!({"id":"chat-gpt","name":"ChatGPT"}));
    }
    methods.push(json!({"id":"chat-gpt-device-code","name":"ChatGPT (device code)"}));
    Ok(
        json!({"engine":"codex","protocolVersion":1,"agentInfo":{"name":"Codex","version":client.version},
        "authStatus":status,"authMethods":methods,"providerConfiguration":true}),
    )
}

async fn authenticate(
    client: &Client,
    record: &Value,
    method: &str,
    key: Option<&str>,
    attempt: Option<&elicitation::Attempt>,
    events: &mut mpsc::Receiver<Value>,
) -> Result<()> {
    let params = match method {
        "api-key" => {
            let key = key
                .map(str::to_owned)
                .or_else(|| native::variable(record, "CODEX_API_KEY"))
                .or_else(|| native::variable(record, "OPENAI_API_KEY"))
                .ok_or(FAILED)?;
            json!({"type":"apiKey","apiKey":key})
        }
        "chat-gpt" if native::variable(record, "NO_BROWSER").is_none() => json!({"type":"chatgpt"}),
        "chat-gpt-device-code" => json!({"type":"chatgptDeviceCode"}),
        _ => return Err(FAILED),
    };
    if method != "api-key" {
        if client
            .request("account/read", json!({"refreshToken":true}))
            .await
            .is_ok_and(|r| r["account"]["type"] == "chatgpt")
        {
            return Ok(());
        }
        attempt.ok_or(FAILED)?;
    }
    let reply = client.request("account/login/start", params).await?;
    let id = &reply["loginId"];
    match (method, reply["type"].as_str()) {
        ("api-key", Some("apiKey")) if id.is_null() => (),
        ("chat-gpt", Some("chatgpt")) | ("chat-gpt-device-code", Some("chatgptDeviceCode"))
            if display(id).is_some() =>
        {
            let (url, message) = if method == "chat-gpt" {
                (&reply["authUrl"], "Sign in to ChatGPT".to_owned())
            } else {
                (
                    &reply["verificationUrl"],
                    format!(
                        "Sign in to ChatGPT and enter this code: {}",
                        display(&reply["userCode"]).ok_or(FAILED)?
                    ),
                )
            };
            let accepted = attempt
                .ok_or(FAILED)?
                .login(url.as_str().ok_or(FAILED)?, &message)
                .await;
            if accepted.is_err() {
                let _ = client
                    .request("account/login/cancel", json!({"loginId":id}))
                    .await;
                return Err(FAILED);
            }
        }
        _ => return Err(FAILED),
    }
    while let Some(event) = events.recv().await {
        if event.get("loginId") == Some(id) {
            return (event["success"] == true).then_some(()).ok_or(FAILED);
        }
    }
    Err(FAILED)
}
