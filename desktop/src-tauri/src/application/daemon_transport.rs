//! 唯一的 WebView 业务传输。只信任 Tauri 提供的窗口标识，绝不转发任意 URL、凭证或原生管理接口。
use super::{
    daemon::Daemon, desktop_pet_window::DESKTOP_PET_LABEL, error::AppError, state::AppState,
};
use codexly_daemon_client::local::Frame;
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};
use tauri::{
    State, WebviewWindow, http,
    ipc::{Channel, InvokeBody, Request, Response},
};
use tokio::sync::watch;

fn file_route<'a>(parts: &'a [&'a str]) -> Option<&'a [&'a str]> {
    match parts {
        ["projects", id, rest @ ..] if !id.is_empty() => Some(rest),
        ["temporary", rest @ ..] => Some(rest),
        _ => None,
    }
}

fn allowed(label: &str, method: &str, path: &str, asset: bool) -> bool {
    let Some(path) = path.strip_prefix("/v1/") else {
        return false;
    };
    let parts = path.split('/').collect::<Vec<_>>();
    let main = label == "main";
    let file = label
        .strip_prefix("project-file-")
        .is_some_and(|v| v.parse::<u64>().is_ok());
    if asset {
        if method != "GET" {
            return false;
        }
        if matches!(parts.as_slice(), ["pets", "assets", _]) {
            return main || label == DESKTOP_PET_LABEL;
        }
        if let Some(rest) = file_route(&parts) {
            return match rest {
                ["files", "image" | "pdf"] => main || file,
                ["attachments", _] | ["tasks", _, "attachments" | "command-output", _] => main,
                _ => false,
            };
        }
        return main
            && matches!(
                parts.as_slice(),
                ["system", "backgrounds", _]
                    | ["workbench-background", "bing"]
                    | ["workbench-background", "bing", "image"]
            );
    }
    if main {
        // 原生壁纸只走精确匹配的私有接口。首次导入由后台检查存储是否已经初始化。
        if path == "system/backgrounds" {
            return matches!(method, "GET" | "POST");
        }
        if path == "system/preferences" {
            return method == "POST";
        }
        // 首段只能是后台的固定路由名，拒绝编码变体绕过 system 隔离。
        let resource = parts[0];
        return !resource.is_empty()
            && resource != "system"
            && resource
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c == b'-');
    }
    if label == DESKTOP_PET_LABEL {
        return method == "GET" && path == "pets";
    }
    if !file {
        return false;
    }
    matches!(
        (method, file_route(&parts)),
        (
            "GET",
            Some(["files", "source" | "text"] | ["files", "text", "revision"])
        ) | ("POST", Some(["files", "text"] | ["open"]))
    )
}

fn request_key(label: &str, id: &str) -> Result<String, AppError> {
    if uuid::Uuid::parse_str(id).is_err() {
        return Err(AppError::FilesystemRequestFailed);
    }
    Ok(format!("{label}:{id}"))
}

#[tauri::command]
pub async fn daemon_request(
    window: WebviewWindow,
    request: Request<'_>,
    state: State<'_, AppState>,
    daemon: State<'_, Daemon>,
) -> Result<Response, AppError> {
    let field = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|value| value.to_str().ok())
            .ok_or(AppError::FilesystemRequestFailed)
    };
    let method = field("x-request-method")?;
    let uri = field("x-request-path")?
        .parse::<http::Uri>()
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    if !allowed(window.label(), method, uri.path(), false) {
        return Err(AppError::FilesystemRequestFailed);
    }
    let key = request_key(window.label(), field("x-request-id")?)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::FilesystemRequestFailed);
    };
    let mut builder = http::Request::builder().method(method).uri(uri);
    for name in ["content-type", "idempotency-key"] {
        if let Some(value) = request.headers().get(format!("x-request-{name}")) {
            builder = builder.header(name, value);
        }
    }
    let input = builder
        .body(bytes.clone())
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let result = state
        .requests
        .run(Some(&key), daemon.0.request(input))
        .await
        .ok_or(AppError::RequestCancelled)?
        .map_err(|_| AppError::DaemonUnavailable)?;
    let mut frame = Vec::with_capacity(2 + result.body().len());
    frame.extend_from_slice(&result.status().as_u16().to_be_bytes());
    frame.extend_from_slice(result.body());
    Ok(Response::new(frame))
}

#[tauri::command]
pub fn cancel_native_request(
    window: WebviewWindow,
    request_id: String,
    state: State<'_, AppState>,
) -> Result<bool, AppError> {
    Ok(state
        .requests
        .cancel(&request_key(window.label(), &request_id)?))
}

#[derive(Default)]
pub(super) struct Subscriptions {
    next: AtomicU32,
    streams: Mutex<HashMap<u32, Subscription>>,
}

struct Subscription {
    ack: watch::Sender<u64>,
    latest: watch::Sender<(u64, String)>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    stream_id: u32,
    delivery_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    timing: Option<(i128, u64)>,
    data: Option<String>,
}

#[tauri::command]
pub fn acknowledge_runtime_events(
    window: WebviewWindow,
    stream_id: u32,
    delivery_ids: Vec<u64>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if window.label() != "main" || delivery_ids.len() > 64 {
        return Err(AppError::FilesystemRequestFailed);
    }
    // 单个 Tauri Channel 有序到达，确认按连续批次提交。延迟重试只前移水位，不能倒退。
    let streams = state
        .subscriptions
        .streams
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let (Some(sender), Some(ack)) = (streams.get(&stream_id), delivery_ids.into_iter().max()) {
        sender.ack.send_if_modified(|last| {
            if ack > *last {
                *last = ack;
                true
            } else {
                false
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub fn daemon_send(
    window: WebviewWindow,
    stream_id: u32,
    sequence: u64,
    data: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if window.label() != "main" || data.len() > 65536 || sequence == 0 {
        return Err(AppError::FilesystemRequestFailed);
    }
    let streams = state
        .subscriptions
        .streams
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(stream) = streams.get(&stream_id) {
        // SDK 上报的是完整选择，快速切换时只需向原连接转发最新帧，乱序的 IPC 不能覆盖新选择。
        stream.latest.send_if_modified(|last| {
            if sequence <= last.0 {
                return false;
            }
            *last = (sequence, data);
            true
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn daemon_subscribe(
    window: WebviewWindow,
    request_id: String,
    path: String,
    on_event: Channel<Delivery>,
    profile: Option<bool>,
    state: State<'_, AppState>,
    daemon: State<'_, Daemon>,
) -> Result<u16, AppError> {
    let uri = path
        .parse::<http::Uri>()
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    if window.label() != "main"
        || !allowed(window.label(), "GET", uri.path(), false)
        || !uri.path().ends_with("/events")
    {
        return Err(AppError::FilesystemRequestFailed);
    }
    let key = request_key(window.label(), &request_id)?;
    let subscriptions = &state.subscriptions;
    let stream_id = subscriptions.next.fetch_add(1, Ordering::Relaxed);
    let (ack, receiver) = watch::channel(0);
    let (latest, outgoing) = watch::channel((0, String::new()));
    subscriptions
        .streams
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(stream_id, Subscription { ack, latest });
    let profile = profile.unwrap_or(false);
    let delivery = forward(
        &daemon, &path, stream_id, on_event, receiver, outgoing, profile,
    );
    let status = state.requests.run(Some(&key), delivery).await;
    subscriptions
        .streams
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&stream_id);
    Ok(status.unwrap_or(1000))
}

async fn forward(
    daemon: &Daemon,
    path: &str,
    stream_id: u32,
    channel: Channel<Delivery>,
    mut ack: watch::Receiver<u64>,
    mut outgoing: watch::Receiver<(u64, String)>,
    profile: bool,
) -> u16 {
    let Ok(mut socket) = daemon.0.subscribe(path).await else {
        return 1006;
    };
    if channel
        .send(Delivery {
            stream_id,
            delivery_id: 0,
            timing: None,
            data: None,
        })
        .is_err()
    {
        return 1001;
    }
    let mut sent = 0;
    let mut pending = VecDeque::new();
    let mut bytes = 0usize;
    loop {
        // 限制的是尚未被界面消费的包。慢窗口只对自己的套接字施加背压，超时让 SDK 按检查点恢复。
        while let Some(&(id, size)) = pending.front() {
            if id <= *ack.borrow_and_update() {
                bytes -= size;
                pending.pop_front();
            } else if pending.len() >= 64 || bytes >= 1024 * 1024 {
                if !matches!(
                    tokio::time::timeout(Duration::from_secs(30), ack.changed()).await,
                    Ok(Ok(()))
                ) {
                    return 1013;
                }
            } else {
                break;
            }
        }
        let data = tokio::select! {
            frame = socket.receive() => match frame {
                Ok(Frame::Text(text)) => text,
                Ok(Frame::Close(code)) => return code,
                Err(_) => return 1006,
            },
            changed = outgoing.changed() => {
                if changed.is_err() { return 1001; }
                let data = outgoing.borrow_and_update().1.clone();
                if !matches!(tokio::time::timeout(Duration::from_secs(30), socket.send(data)).await, Ok(Ok(()))) {
                    return 1006;
                }
                continue;
            }
        };
        sent += 1;
        pending.push_back((sent, data.len()));
        bytes += data.len();
        if channel
            .send(Delivery {
                stream_id,
                delivery_id: sent,
                // 只在监测开启时采集。等待套接字期间可能已收到确认，按最新水位计算未确认包数。
                timing: profile.then(|| {
                    (
                        time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000,
                        sent.saturating_sub(*ack.borrow()),
                    )
                }),
                data: Some(data),
            })
            .is_err()
        {
            return 1001;
        }
    }
}

fn allowed_origin<'a>(
    headers: &'a http::HeaderMap,
    app_origin: &str,
) -> Option<Option<&'a http::HeaderValue>> {
    match headers.get(http::header::ORIGIN) {
        None => Some(None),
        Some(origin) if origin == app_origin => Some(Some(origin)),
        Some(_) => None,
    }
}

pub async fn respond(
    app: &tauri::AppHandle,
    label: &str,
    request: http::Request<Vec<u8>>,
) -> http::Response<Vec<u8>> {
    let mut app_origin = if cfg!(windows) {
        "http://tauri.localhost".to_owned()
    } else {
        "tauri://localhost".to_owned()
    };
    if tauri::is_dev()
        && let Some(url) = &app.config().build.dev_url
    {
        app_origin = url.origin().ascii_serialization();
    }
    let origin = allowed_origin(request.headers(), &app_origin);
    use tauri::Manager;
    let mut response = http::Response::new(Vec::new());
    *response.status_mut() = http::StatusCode::FORBIDDEN;
    if origin.is_some()
        && allowed(label, request.method().as_str(), request.uri().path(), true)
        && let Some(target) = request.uri().path_and_query()
        && let Some(daemon) = app.try_state::<Daemon>()
    {
        let mut input = http::Request::new(vec![]);
        *input.uri_mut() = http::Uri::from(target.clone());
        for key in [http::header::RANGE, http::header::IF_NONE_MATCH] {
            if let Some(value) = request.headers().get(&key) {
                input.headers_mut().insert(key, value.clone());
            }
        }
        match daemon.0.request(input).await {
            Ok(raw) => response = raw.map(|bytes| bytes.to_vec()),
            Err(_) => *response.status_mut() = http::StatusCode::SERVICE_UNAVAILABLE,
        }
    }
    use http::{HeaderValue, header};
    let headers = response.headers_mut();
    if let Some(Some(origin)) = origin {
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("Content-Range"),
        );
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    }
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    // 附件媒体类型可来自输入元数据，作为文档嵌入时禁止其中的脚本和网络请求。
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; base-uri 'none'; form-action 'none'"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn window_permissions_apply_to_business_and_resource_requests() {
        let file = "project-file-4";
        let pet = DESKTOP_PET_LABEL;
        for label in ["main", file, pet, "unknown"] {
            assert!(!allowed(label, "POST", "/v1/system/prepare-update", false));
            for resource in [
                "/v1/system/preferences",
                "/v1/%73ystem/events",
                "/v1/system/terminal-root",
            ] {
                assert!(!allowed(label, "GET", resource, false));
                assert!(!allowed(label, "GET", resource, true));
            }
            for (method, path, asset) in [
                ("POST", "/v1/temporary/tasks", false),
                ("GET", "/v1/projects/p/tasks/t/attachments/a", true),
                ("POST", "/v1/projects/p/git/push", false),
                ("POST", "/v1/project-directories", false),
                ("GET", "/v1/system/backgrounds/a", true),
                ("GET", "/v1/metrics/events", false),
            ] {
                assert_eq!(
                    allowed(label, method, path, asset),
                    label == "main",
                    "{path}"
                );
            }
            assert!(!allowed(label, "GET", "/v1/projects/p/tasks", true));
            assert!(!allowed(label, "POST", "/v1/projects/p/files/pdf", true));
            for (method, path) in [
                ("GET", "/v1/system/backgrounds"),
                ("POST", "/v1/system/backgrounds"),
                ("POST", "/v1/system/preferences"),
            ] {
                assert_eq!(allowed(label, method, path, false), label == "main");
                assert!(!allowed(label, method, path, true));
            }
            assert!(!allowed(label, "PUT", "/v1/system/preferences", false));
            assert!(!allowed(label, "POST", "/v1/system/terminal-root", false));
            assert!(!allowed(label, "POST", "/v1/system/backgrounds/a", false));
        }
        assert!(allowed(file, "GET", "/v1/projects/p/files/pdf", true));
        assert!(allowed(file, "POST", "/v1/temporary/files/text", false));
        assert!(!allowed(
            file,
            "POST",
            "/v1/projects/p/files/text/revision",
            false
        ));
        assert!(allowed(pet, "GET", "/v1/pets/assets/p", true));
        assert!(!allowed(pet, "GET", "/v1/temporary/files/text", false));
        assert!(allowed(pet, "GET", "/v1/pets", false));
    }
    #[test]
    fn attachment_preview_cors_only_accepts_the_configured_origin() {
        let mut headers = http::HeaderMap::new();
        let app = "tauri://localhost";
        assert_eq!(allowed_origin(&headers, app), Some(None));
        headers.insert(http::header::ORIGIN, http::HeaderValue::from_static(app));
        assert_eq!(
            allowed_origin(&headers, app),
            Some(headers.get(http::header::ORIGIN))
        );
        for origin in ["null", "https://example.test", "http://localhost:1420"] {
            headers.insert(http::header::ORIGIN, http::HeaderValue::from_static(origin));
            assert_eq!(allowed_origin(&headers, app), None);
        }
    }
}
