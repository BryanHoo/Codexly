use super::*;
use axum::{
    extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    http::{HeaderMap, Method, header},
    middleware::Next,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::watch;

#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    pub(super) pairing_code: Credential,
    pub(super) session_ttl_ms: Option<u64>,
}

#[derive(Default)]
pub struct Sessions {
    failures: HashMap<IpAddr, (Instant, u8)>,
    active: HashMap<[u8; 32], (Instant, Option<Instant>, watch::Sender<()>)>,
}
pub fn cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .find_map(|s| s.trim().strip_prefix("codexly_session="))
}

mod password;
mod resume;
mod views;
pub use password::{Credential, Verifier};
pub use resume::Resume;

fn fingerprint(id: &str) -> [u8; 32] {
    Sha256::digest(id.as_bytes()).into()
}

impl Sessions {
    fn session(&mut self, headers: &HeaderMap) -> Option<(Option<Instant>, watch::Receiver<()>)> {
        let id = &fingerprint(cookie(headers)?);
        let (_, deadline, tx) = self.active.get(id)?;
        if deadline.is_some_and(|d| d <= Instant::now()) {
            self.active.remove(id);
            return None;
        }
        Some((*deadline, tx.subscribe()))
    }
}

impl Config {
    /// 配对和反向代理都可能把文件交给另一台设备。权限只从入口配置推导，不采信浏览器传入的域名或标头。
    pub(super) fn remote_files(&self) -> bool {
        self.access.is_some() || !self.allowed_hosts.is_empty()
    }
}

fn status(state: &Server, auth: bool) -> Response {
    let paired = state.config.access.is_some();
    let mut response = Json(json!({
        "authenticated": auth || !paired,
        "version": 1,
        "mode": if paired { "lan" } else { "local" }
    }))
    .into_response();
    // 旧 SDK 严格校验 v1 JSON，响应头单独告知文件打开方式，代理入口不需要启用配对。
    if state.config.remote_files() {
        response
            .headers_mut()
            .insert("x-codexly-file-access", HeaderValue::from_static("remote"));
    }
    response
}

pub async fn info(
    State(state): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let valid = state.sessions.lock().await.session(&headers).is_some();
    let mut response = status(&state, valid);
    if connections::local(&state.config) && web_access::trusted_local(&state, peer, &headers, false)
    {
        response
            .headers_mut()
            .insert("x-codexly-connections", HeaderValue::from_static("1"));
    }
    // 只响应直连握手。旧入口、免配对端口和普通页面都不会被误认为可配对的目标。
    if state.config.access.is_some() && headers.get("x-codexly-direct").is_some_and(|v| v == "1") {
        match connections::identity(&state).await {
            Ok(id) => {
                response.headers_mut().insert(connections::TARGET, id);
            }
            Err(err) => return err,
        }
    }
    response
}
pub async fn logout(State(state): State<App>, headers: HeaderMap) -> Response {
    if let Some(id) = cookie(&headers) {
        state.sessions.lock().await.active.remove(&fingerprint(id));
    }
    let mut res = status(&state, false);
    res.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("codexly_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"),
    );
    res
}
pub async fn pair(
    State(state): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Input,
) -> Response {
    let Ok(Json(input)) = body else {
        return invalid();
    };
    let Some(code) = input["code"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 512)
    else {
        return invalid();
    };
    let Some(access) = &state.config.access else {
        return status(&state, true);
    };
    let mut store = state.sessions.lock().await;
    let now = Instant::now();
    store
        .active
        .retain(|_, (_, end, _)| end.is_none_or(|d| d > now));
    store
        .failures
        .retain(|_, (first, _)| now.duration_since(*first) < Duration::from_secs(60));
    let limited = || {
        (StatusCode::TOO_MANY_REQUESTS,Json(json!({"code":"PAIRING_RATE_LIMITED","message":"Pairing request failed","retryable":true}))).into_response()
    };
    if store.failures.len() >= 1000
        && !store.failures.contains_key(&peer.ip())
        && let Some(ip) = store
            .failures
            .iter()
            .min_by_key(|(_, v)| v.0)
            .map(|(k, _)| *k)
    {
        store.failures.remove(&ip);
    }
    // 在释放锁之前预占尝试次数，防止并发校验或主动断开绕过限流。
    // 阻塞散列期间允许已配对请求继续访问，成功后只退还本窗口内自己的次数。
    let (start, count) = store.failures.entry(peer.ip()).or_insert((now, 0));
    if *count >= 5 {
        return limited();
    }
    *count += 1;
    let window = *start;
    drop(store);
    let valid = access.pairing_code.verify(code).await;
    if matches!(valid, Ok(false)) {
        return error(
            StatusCode::FORBIDDEN,
            "PAIRING_FAILED",
            "Pairing request failed",
        );
    }
    let mut store = state.sessions.lock().await;
    if let Some((start, count)) = store.failures.get_mut(&peer.ip())
        && *start == window
    {
        *count -= 1;
        if *count == 0 {
            store.failures.remove(&peer.ip());
        }
    }
    if valid.is_err() {
        return limited();
    }
    let now = Instant::now();
    // 每个会话独立持有发送端，注销、过期和容量淘汰均会唤醒该会话的所有订阅。
    if store.active.len() >= 1000
        && let Some(id) = store
            .active
            .iter()
            .min_by_key(|(_, v)| v.0)
            .map(|(id, _)| *id)
    {
        store.active.remove(&id);
    }
    let id = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let ttl = access.session_ttl_ms.map(Duration::from_millis);
    let mut value = format!("codexly_session={id}; Path=/; HttpOnly; SameSite=Strict");
    if let Some(ttl) = ttl {
        value.push_str(&format!("; Max-Age={}", ttl.as_millis().div_ceil(1000)));
        // HTTP 日期仅支持四位年份。超长会话仍由 Max-Age 和服务端单调时钟控制。
        if let Some(expiry) = SystemTime::now().checked_add(ttl)
            && expiry
                .duration_since(SystemTime::UNIX_EPOCH)
                .is_ok_and(|d| d.as_secs() < 253_402_300_800)
        {
            value.push_str(&format!("; Expires={}", httpdate::fmt_http_date(expiry)));
        }
    }
    let Ok(value) = HeaderValue::from_str(&value) else {
        return invalid();
    };
    store.active.insert(
        fingerprint(&id),
        (now, ttl.map(|d| now + d), watch::channel(()).0),
    );
    let mut res = status(&state, true);
    res.headers_mut().insert(header::SET_COOKIE, value);
    res
}

fn allowed(req: &Request, state: &Server) -> bool {
    let headers = req.headers();
    if headers.get_all(header::HOST).iter().count() != 1 || req.uri().authority().is_some() {
        return false;
    }
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if host.ends_with(':') || host.contains(['@', '/', '?', '#', '\\', '%', ' ', '\t']) {
        return false;
    }
    let write = !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
    let origin = if headers.contains_key(header::UPGRADE)
        || write && (headers.contains_key(header::ORIGIN) || cookie(headers).is_some())
    {
        let Some(origin) = headers
            .get(header::ORIGIN)
            .and_then(|s| s.to_str().ok())
            .and_then(|s| url::Url::parse(s).ok())
        else {
            return false;
        };
        if headers.get_all(header::ORIGIN).iter().count() != 1
            || !matches!(origin.scheme(), "http" | "https")
            || !origin.username().is_empty()
            || origin.password().is_some()
        {
            return false;
        }
        Some(origin)
    } else {
        None
    };
    // 使用浏览器的协议归一化默认端口，兼容 HTTPS 代理保留的显式 :443。
    let scheme = origin.as_ref().map_or("http", url::Url::scheme);
    let Ok(url) = url::Url::parse(&format!("{scheme}://{host}")) else {
        return false;
    };
    let Some(name) = url.host_str() else {
        return false;
    };
    if origin.is_some_and(|o| o.host() != url.host() || o.port() != url.port()) {
        return false;
    }
    // 仅配对入口接受任意有效域名或 IP，免配对入口始终检查白名单。
    if state.config.access.is_some() {
        return url.domain().is_none_or(start_options::valid_domain_name);
    }
    matches!(name, "localhost" | "127.0.0.1" | "[::1]")
        || state.config.allowed_hosts.iter().any(|h| h == name)
}

pub async fn guard(State(state): State<App>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let api = path.starts_with("/v1/");
    let assets = path.starts_with("/assets/");
    let anonymous = matches!(
        (req.method(), path),
        (&Method::GET, "/v1/access" | "/v1/health") | (&Method::POST, "/v1/access/pair")
    );
    // 仅记录路由模板，路径实值、请求体、查询参数和 Cookie 均不能进入诊断。
    let route = req
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .cloned();
    let method = req.method().clone();
    let start = Instant::now();
    let mut response = if !allowed(&req, &state) {
        error(StatusCode::FORBIDDEN, "ACCESS_DENIED", "Access denied")
    } else if let Some(expected) = req.headers().get(connections::TARGET)
        && (state.config.access.is_none()
            || connections::identity(&state).await.as_ref().ok() != Some(expected))
    {
        // 地址或端口被其他实例占用时，连读请求也不能落到新的实例上。
        connections::identity_changed()
    } else if api
        && !anonymous
        && state.config.access.is_some()
        && state.sessions.lock().await.session(req.headers()).is_none()
    {
        error(StatusCode::UNAUTHORIZED, "ACCESS_DENIED", "Access denied")
    } else if state.config.desktop_web && path == "/v1/app-update" {
        // 桌面安装包不能执行 npm 安装，也不复用独立 CLI 的升级回执。
        error(
            StatusCode::FORBIDDEN,
            "ACCESS_DENIED",
            "Use the desktop updater",
        )
    } else {
        // 先认证并核查当前入口授予的目录，再读取回执、升级 WebSocket 或进入业务路由。
        match visibility::authorize(&state, &mut req).await {
            Ok(()) => next.run(req).await,
            Err(response) => response,
        }
    };
    if api
        && (!response.status().is_success()
            || start.elapsed() >= Duration::from_secs(1)
            || !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS))
    {
        state.diagnostics.record(Some(state.policy), json!({"time":jiff::Timestamp::now().as_millisecond(),"method":method.as_str(),"route":route.as_ref().map(|r|r.as_str()),"statusCode":response.status().as_u16(),"durationMs":start.elapsed().as_millis()})).await;
    }
    let cache = if assets && response.status().is_success() {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    let ok = response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED;
    let h = response.headers_mut();
    if !ok
        || !h
            .get(header::CACHE_CONTROL)
            .is_some_and(|v| v.as_bytes().starts_with(b"private,"))
    {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    }
    // PDF 预览需要同源内嵌。其他文档和错误页仍禁止被第三方页面加载。
    let pdf = ok
        && h.get(header::CONTENT_TYPE)
            .is_some_and(|value| value == "application/pdf");
    let policy = if pdf {
        "default-src 'none'; frame-ancestors 'self'; base-uri 'none'"
    } else {
        "default-src 'self'; base-uri 'none'; connect-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; img-src 'self' blob: data:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'"
    };
    h.insert("content-security-policy", HeaderValue::from_static(policy));
    for (key, value) in [
        (
            "permissions-policy",
            "camera=(), geolocation=(), microphone=()",
        ),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", if pdf { "SAMEORIGIN" } else { "DENY" }),
    ] {
        h.insert(key, HeaderValue::from_static(value));
    }
    response
}

const HEARTBEAT: Duration = Duration::from_secs(30);

pub(crate) struct Heartbeat {
    deadline: tokio::time::Instant,
    awaiting_pong: bool,
    views: Option<views::Subscription>,
}

impl Heartbeat {
    pub(crate) fn new() -> Self {
        Self {
            deadline: tokio::time::Instant::now() + HEARTBEAT,
            awaiting_pong: false,
            views: None,
        }
    }

    // 两类订阅共用连接级期限，业务事件和普通消息都不能延长它。
    // 返回 None 让交付循环退出，随连接一起释放订阅，无需等待对端关闭。
    pub(crate) async fn wait<T, E>(
        &mut self,
        socket: &mut WebSocket,
        change: impl Future<Output = Result<T, E>>,
    ) -> Option<T> {
        tokio::pin!(change);
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(self.deadline) => {
                    if self.awaiting_pong {
                        return None;
                    }
                    let ping = socket.send(Message::Ping(Default::default()));
                    tokio::time::timeout(HEARTBEAT, ping).await.ok()?.ok()?;
                    // 从写入成功开始计时，给客户端完整的回复窗口。
                    self.deadline = tokio::time::Instant::now() + HEARTBEAT;
                    self.awaiting_pong = true;
                }
                incoming = socket.recv() => match incoming?.ok()? {
                    Message::Close(_) => return None,
                    Message::Pong(_) => self.awaiting_pong = false,
                    Message::Text(text) => {
                        if let Some(views) = &mut self.views {
                            views.update(&text);
                        }
                    }
                    _ => {}
                },
                result = &mut change => return result.ok(),
            }
        }
    }
}

pub async fn events(
    State(state): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    axum::extract::Path(params): axum::extract::Path<HashMap<String, String>>,
    axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let session = state.sessions.lock().await.session(&headers);
    if state.config.access.is_some() && session.is_none() {
        return error(StatusCode::UNAUTHORIZED, "ACCESS_DENIED", "Access denied");
    }
    let topic = match uri.path() {
        "/v1/scheduled-tasks/events" => Some("scheduled-tasks.changed"),
        "/v1/acp/plans/events" => Some("acp-plans.changed"),
        _ => None,
    };
    let project = match params.get("id") {
        Some(id) if id == "temporary" => return missing(),
        Some(id) => match state.catalog.call("project.read", json!({"id":id})).await {
            Ok(p) if !p.is_null() => Some(id.clone()),
            _ => return missing(),
        },
        None if uri.path() == "/v1/temporary/events" => Some("temporary".to_owned()),
        _ => None,
    };
    let after = query
        .get("afterSequence")
        .and_then(|n| n.parse::<u64>().ok());
    let notifications = query.get("notifications").is_some_and(|s| s == "1");
    if project.is_some() && after.is_none() {
        return invalid();
    }
    let mut events = state.events.subscribe();
    let connections = connections::local(&state.config)
        && web_access::trusted_local(&state, peer, &headers, false);
    // HTTP 升级后原连接 future 会结束，订阅要单独持有活跃凭证。
    let Some(lease) = state.activity.enter() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(65536).max_frame_size(65536).on_upgrade(move |mut socket| async move {
        let _lease = lease;
        // 撤销和过期同样适用于长连接，发送受阻时也要优先停止交付。
        let revoked=async move {
            if let Some((deadline,mut rx))=session {
                if let Some(deadline)=deadline {
                    let _=tokio::time::timeout_at(deadline.into(),rx.changed()).await;
                } else {
                    let _=rx.changed().await;
                }
            } else {
                std::future::pending::<()>().await
            }
        };
        let deliver=async {
            if let Some(project)=project {
                project_events(&state,&project,after.unwrap_or_default(),notifications,&mut socket).await;
                return;
            }
            let initial=topic.unwrap_or("workbench.ready");
            if socket.send(Message::Text(json!({"type":initial}).to_string().into())).await.is_err() {return}
            let mut heartbeat = Heartbeat::new();
            while let Some(mut event) = heartbeat.wait(&mut socket, events.recv()).await {
                if !connections && event["type"] == "connections.changed" {continue}
                let channel=event["type"].as_str().filter(|kind|matches!(*kind,"scheduled-tasks.changed"|"acp-plans.changed"));
                if topic != channel || !visibility::change(&state, &mut event).await {continue}
                let send = socket.send(Message::Text(event.to_string().into()));
                if !matches!(tokio::time::timeout(Duration::from_secs(30),send).await, Ok(Ok(()))) {break}
            }
        };
        tokio::select! {
            biased;
            _ = revoked => {
                let close=Message::Close(Some(CloseFrame { code:1008, reason:"Access session expired".into() }));
                let _=tokio::time::timeout(Duration::from_secs(1),socket.send(close)).await;
            }
            _ = deliver => {}
        }
    })
}

async fn project_events(
    state: &App,
    project: &str,
    mut after: u64,
    notifications: bool,
    socket: &mut WebSocket,
) {
    let mut heartbeat = Heartbeat::new();
    heartbeat.views = Some(views::Subscription::new(state, project));
    let mut ready = false;
    loop {
        // 读取保留窗口与订阅通知在同一把锁内完成，补发期间到达的增量会触发下一轮读取。
        let mut replay = if ready {
            state.streams.updates(project, after).await
        } else {
            state.streams.replay(project, after).await
        };
        if let Some(reason) = replay.reason {
            let frame = json!({"latestSequence":replay.latest,"sessionId":replay.session,"type":"resync.required","version":3,"reason":reason});
            let _ = socket.send(Message::Text(frame.to_string().into())).await;
            return;
        }
        if !ready {
            let frame = json!({"latestSequence":replay.latest,"sessionId":replay.session,"type":"connection.ready","version":3});
            if socket
                .send(Message::Text(frame.to_string().into()))
                .await
                .is_err()
            {
                return;
            }
            ready = true;
        }
        if !state.config.workspace_roots.is_empty() {
            replay
                .restrict(|id| async move { visibility::task(state, project, &id).await.is_ok() })
                .await;
        }
        for frame in replay.frames(notifications) {
            let write = socket.send(Message::Text(frame.into()));
            match tokio::time::timeout(Duration::from_secs(30), write).await {
                Ok(Ok(())) => (),
                Ok(Err(_)) => return,
                Err(_) => {
                    state.streams.slow_client(project).await;
                    return;
                }
            }
        }
        after = replay.latest;
        if heartbeat
            .wait(socket, replay.changed.changed())
            .await
            .is_none()
        {
            return;
        }
    }
}
