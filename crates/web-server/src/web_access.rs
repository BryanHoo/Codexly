//! 浏览器只能管理当前免配对入口。网关持有端口和密码，后台负责校验 HTTP 请求并通过原注册通道转交。
use super::*;
use axum::http::{HeaderMap, header};
use codexly_daemon_client as ipc;
use serde::Serialize;
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    sync::{mpsc, oneshot},
    time::timeout,
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    pub revision: Uuid,
    pub lan_enabled: Option<bool>,
    pub password: Option<String>,
    pub allow_external_files: Option<bool>,
}

#[derive(Serialize, Deserialize)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

impl Reply {
    pub fn error(status: u16, code: &str) -> Self {
        Self {
            status,
            body: json!({"code":code,"message":"Web access configuration failed","retryable":false}),
        }
    }

    pub fn unavailable() -> Self {
        Self::error(503, "WEB_ACCESS_UNAVAILABLE")
    }
}

pub type Request = (Option<Change>, oneshot::Sender<Reply>);
pub type Control = mpsc::Sender<Request>;

pub fn channel() -> (Control, mpsc::Receiver<Request>) {
    mpsc::channel(8)
}

async fn submit(control: &Control, change: Option<Change>) -> Reply {
    let (send, recv) = oneshot::channel();
    if control.try_send((change, send)).is_err() {
        return Reply::unavailable();
    }
    timeout(Duration::from_secs(15), recv)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_else(Reply::unavailable)
}

// 每条注册连接同一时间只有一个请求。超时直接释放注册，不能把迟到的响应交给下一次操作。
pub async fn relay(stream: &mut ipc::Incoming, (change, respond): Request) -> io::Result<()> {
    if respond.is_closed() {
        return Ok(());
    }
    timeout(Duration::from_secs(18), async {
        ipc::write(stream, &change).await?;
        let _ = respond.send(ipc::read(stream).await?);
        Ok(())
    })
    .await?
}

pub async fn receive(
    mut read: impl AsyncRead + Unpin,
    mut write: impl AsyncWrite + Unpin,
    control: Control,
) -> io::Result<()> {
    loop {
        let input: Value = ipc::read(&mut read).await?;
        let reply = match serde_json::from_value(input) {
            Ok(change) => submit(&control, change).await,
            Err(_) => Reply::error(400, "INVALID_REQUEST"),
        };
        ipc::write(&mut write, &reply).await?;
        write.flush().await?;
    }
}

pub fn routes(control: Option<Control>) -> Router<App> {
    let Some(control) = control else {
        return Router::new();
    };
    Router::new()
        .route("/v1/web-access", get(read).patch(change))
        .layer(DefaultBodyLimit::max(4096))
        .layer(axum::Extension(control))
}

async fn read(
    State(state): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    axum::Extension(control): axum::Extension<Control>,
) -> Response {
    manage(&state, peer, headers, control, None).await
}

async fn change(
    State(state): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    axum::Extension(control): axum::Extension<Control>,
    body: Result<Json<Change>, JsonRejection>,
) -> Response {
    let Ok(Json(change)) = body else {
        return invalid();
    };
    manage(&state, peer, headers, control, Some(change)).await
}

async fn manage(
    state: &Server,
    peer: SocketAddr,
    headers: HeaderMap,
    control: Control,
    change: Option<Change>,
) -> Response {
    if !trusted_local(state, peer, &headers, change.is_some()) {
        return error(StatusCode::FORBIDDEN, "ACCESS_DENIED", "Access denied");
    }
    let reply = submit(&control, change).await;
    (
        StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(reply.body),
    )
        .into_response()
}

// 公开入口的通用 Host 白名单不授予管理权限。写操作必须由实际监听端口的同源页面发起。
pub(super) fn trusted_local(
    state: &Server,
    peer: SocketAddr,
    headers: &HeaderMap,
    write: bool,
) -> bool {
    let port = state.config.port;
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    peer.ip().is_loopback()
        && (host == format!("127.0.0.1:{port}")
            || host == format!("localhost:{port}")
            || (port == 0 && host == "localhost"))
        && !headers.keys().any(|k| {
            k == header::FORWARDED || k.as_str().starts_with("x-forwarded-") || k == "x-real-ip"
        })
        && ((!write && !headers.contains_key(header::ORIGIN))
            || (headers.get_all(header::ORIGIN).iter().count() == 1
                && headers
                    .get(header::ORIGIN)
                    .is_some_and(|v| v.as_bytes() == format!("http://{host}").as_bytes())))
}
