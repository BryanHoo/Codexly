use super::*;
use axum::{
    body::{Body, Bytes, to_bytes},
    extract::MatchedPath,
    middleware::Next,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

type Entry = ([u8; 32], Arc<OnceCell<(Instant, StatusCode, Bytes)>>);
#[derive(Default)]
pub struct Receipts(Mutex<HashMap<(String, String, String), Entry>>);

// 此层只安装在需要幂等的 JSON 写路由。先校验会话再查回执，避免未授权访问缓存。
pub async fn run(State(state): State<App>, req: Request, next: Next) -> Response {
    let Some(key) = req
        .headers()
        .get("idempotency-key")
        .and_then(|s| s.to_str().ok())
        .filter(|s| !s.is_empty() && s.len() <= 256)
    else {
        return invalid();
    };
    // 创建任务只按实际路径区分项目或临时空间。工作区等写操作仍需用查询参数区分目标。
    let route = req
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str);
    let generation = route.is_some_and(|path| {
        path.ends_with("/prompt-optimization") || path.ends_with("/git/commit-message")
    });
    let target = match route {
        Some("/v1/projects/{id}/tasks" | "/v1/temporary/tasks") => req.uri().path().to_owned(),
        _ => req.uri().to_string(),
    };
    let key = (req.method().to_string(), target, key.to_owned());
    let (parts, body) = req.into_parts();
    let Ok(bytes) = to_bytes(body, 1024 * 1024).await else {
        return error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "INVALID_REQUEST",
            "Request is too large",
        );
    };
    // serde_json 默认按键排序各层对象并保留数组顺序。只规范化指纹，原始正文仍交给路由校验。
    let digest: [u8; 32] = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => Sha256::digest(value.to_string()),
        Err(_) => Sha256::digest(&bytes),
    }
    .into();
    let cell = {
        let mut items = state.receipts.0.lock().await;
        items.retain(|_, (_, cell)| match cell.get() {
            Some((t, status, _)) => status.is_success() && t.elapsed() < Duration::from_secs(600),
            None => Arc::strong_count(cell) > 1,
        });
        if items.len() >= 1000 && !items.contains_key(&key) {
            let oldest = items
                .iter()
                .filter_map(|(k, (_, c))| c.get().map(|(t, _, _)| (k, *t)))
                .min_by_key(|(_, t)| *t)
                .map(|(k, _)| k.clone());
            let Some(old) = oldest else {
                return error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "IDEMPOTENCY_CAPACITY_EXCEEDED",
                    "Too many idempotent requests are in progress",
                );
            };
            items.remove(&old);
        }
        let (known, cell) = items.entry(key).or_insert_with(|| (digest, Arc::default()));
        if *known != digest {
            return error(
                StatusCode::CONFLICT,
                "IDEMPOTENCY_CONFLICT",
                "Idempotency key was already used with another request",
            );
        }
        cell.clone()
    };
    let work = async move {
        let (_, status, body) = cell
            .get_or_init(|| async move {
                let res = next
                    .run(Request::from_parts(parts, Body::from(bytes)))
                    .await;
                let code = res.status();
                match to_bytes(res.into_body(), 16 * 1024 * 1024).await {
                    Ok(data) => (Instant::now(), code, data),
                    Err(_) => (
                        Instant::now(),
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Bytes::from_static(b"{}"),
                    ),
                }
            })
            .await;
        (*status, body.clone())
    };
    let (code, body) = if generation {
        // 辅助生成跟随 HTTP 请求。断连或超时会释放 ACP 请求并发送 cancelId，
        // OnceCell 未完成时可由仍在等待的同键请求接手，不会缓存取消结果。
        match tokio::time::timeout(Duration::from_secs(60), work).await {
            Ok(result) => result,
            Err(_) => return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"code":"PROVIDER_ERROR","message":"ACP generation request timed out","retryable":true})),
            ).into_response(),
        }
    } else {
        // 普通写入可能已产生副作用，客户端断开后继续执行并保存回执。
        match tokio::spawn(work).await {
            Ok(result) => result,
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    };
    (
        code,
        [("content-type", "application/json; charset=utf-8")],
        body,
    )
        .into_response()
}
