use super::*;
use axum::{
    body::{Body, Bytes, to_bytes},
    extract::MatchedPath,
    middleware::Next,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::Weak,
    time::{Duration, Instant},
};
use tokio::sync::{OnceCell, OwnedMutexGuard};

// Git 服务按路径正文累计 32 MiB，为数组、转义和其余字段留出传输余量。
pub const GIT_BODY_LIMIT: usize = 36 * 1024 * 1024;

pub fn scoped_id(kind: &str, id: &str, key: &str) -> String {
    let hash = Sha256::digest(json!([kind, id, key]).to_string());
    // 保留原链接的 UUID 形状，用自定义 UUIDv8 绑定项目和幂等键，跨进程重试仍命中同一对象。
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).to_string()
}

fn request_digest(bytes: &[u8]) -> [u8; 32] {
    // 工作区一起构建时 ACP 启用 preserve_order，显式排序才能让字段顺序不同的重试命中同一回执。
    match serde_json::from_slice::<Value>(bytes) {
        Ok(mut value) => {
            value.sort_all_objects();
            Sha256::digest(value.to_string())
        }
        Err(_) => Sha256::digest(bytes),
    }
    .into()
}

type Key = ([u8; 32], String, String, String);
type Reply = OnceCell<(StatusCode, Bytes)>;
type Entry = ([u8; 32], Option<Arc<Reply>>);
const MAX_ENTRIES: usize = 1000;
const MAX_CACHED_BYTES: usize = 32 * 1024 * 1024;
const RETENTION: Duration = Duration::from_secs(600);

#[derive(Default)]
pub struct Receipts {
    submissions: HashMap<(String, String), Weak<Mutex<()>>>,
    entries: HashMap<Arc<Key>, Entry>,
    completed: VecDeque<(Instant, Arc<Key>, usize)>,
    bytes: usize,
}

// 不同入口的权限与工作区可能不同，不能共享 HTTP 响应。仅按 SQLite 账本的主键
// 协调正在执行的投递，等先到者落盘后各自核验任务和指纹。进程退出时没有可等待的
// 执行者，未知结果仍由账本拒绝重发。等待期间绝不持有全局回执锁。
pub async fn lock_submission(state: &Server, project: &str, key: &str) -> OwnedMutexGuard<()> {
    let lock = {
        let mut receipts = state.receipts.lock().await;
        receipts
            .submissions
            .retain(|_, lock| lock.strong_count() > 0);
        let entry = receipts
            .submissions
            .entry((project.to_owned(), key.to_owned()))
            .or_default();
        let lock = entry.upgrade().unwrap_or_default();
        *entry = Arc::downgrade(&lock);
        lock
    };
    lock.lock_owned().await
}

impl Receipts {
    fn expire_first(&mut self) {
        if let Some((_, key, size)) = self.completed.pop_front() {
            self.bytes -= size;
            self.entries.remove(&key);
        }
    }

    fn reserve(&mut self, key: &Arc<Key>, digest: [u8; 32]) -> Result<Arc<Reply>, Response> {
        // 按完成顺序清退，不为每次写入扫描整个缓存。在途请求没有到期时间。
        while self
            .completed
            .front()
            .is_some_and(|(at, _, _)| at.elapsed() >= RETENTION)
        {
            self.expire_first();
        }
        if let Some((known, reply)) = self.entries.get(key) {
            let Some(cell) = reply else {
                return Err(error(
                    StatusCode::CONFLICT,
                    "IDEMPOTENCY_CONFLICT",
                    "Request already completed. Refresh to read the current state",
                ));
            };
            if cell.initialized() || Arc::strong_count(cell) > 1 {
                if *known != digest {
                    return Err(error(
                        StatusCode::CONFLICT,
                        "IDEMPOTENCY_CONFLICT",
                        "Idempotency key was already used with another request",
                    ));
                }
                return Ok(cell.clone());
            }
            // 唯一等待者取消了辅助生成，没有回执也没有其他执行者。
            self.entries.remove(key);
        }
        if self.entries.len() >= MAX_ENTRIES {
            if self.completed.is_empty() {
                self.entries
                    .retain(|_, (_, cell)| cell.as_ref().is_some_and(|c| Arc::strong_count(c) > 1));
                if self.entries.len() >= MAX_ENTRIES {
                    return Err(error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "IDEMPOTENCY_CAPACITY_EXCEEDED",
                        "Too many idempotent requests are in progress",
                    ));
                }
            } else {
                self.expire_first();
            }
        }
        let cell = Arc::new(Reply::new());
        self.entries
            .insert(key.clone(), (digest, Some(cell.clone())));
        Ok(cell)
    }

    fn finish(&mut self, key: Arc<Key>, status: StatusCode, size: usize) {
        if !status.is_success() {
            self.entries.remove(&key);
            return;
        }
        self.completed.push_back((Instant::now(), key, size));
        self.bytes += size;
        // 目录和队列可能包含整页数据。优先释放旧正文，保留操作身份，避免大响应挤掉回执后再次执行。
        // 已经加入的等待者各自持有 OnceCell，仍能收到原始结果。
        for (_, key, size) in &mut self.completed {
            if self.bytes <= MAX_CACHED_BYTES {
                break;
            }
            if let Some((_, body)) = self.entries.get_mut(key) {
                *body = None;
                self.bytes -= std::mem::take(size);
            }
        }
    }
}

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
    // 先隔离授权范围，防止受限入口用同一个键拿到高权限入口的响应。
    let key = Arc::new((
        state.policy,
        req.method().to_string(),
        target,
        key.to_owned(),
    ));
    let limit = if route
        .is_some_and(|path| path.ends_with("/git/commits") || path.ends_with("/git/commit-message"))
    {
        GIT_BODY_LIMIT
    } else {
        1024 * 1024
    };
    let (mut parts, body) = req.into_parts();
    let Ok(bytes) = to_bytes(body, limit).await else {
        return error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "INVALID_REQUEST",
            "Request is too large",
        );
    };
    // 大清单的解析和摘要计算交给阻塞线程，避免拖慢同一执行器上的交互请求。
    let digest = if bytes.len() > 1024 * 1024 {
        let input = bytes.clone();
        let Ok(digest) = tokio::task::spawn_blocking(move || request_digest(&input)).await else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        digest
    } else {
        request_digest(&bytes)
    };
    // 数据库需要在提交时保存同一个规范化摘要，避免重复解析大草稿。
    parts.extensions.insert(digest);
    let cell = match state.receipts.lock().await.reserve(&key, digest) {
        Ok(cell) => cell,
        Err(response) => return response,
    };
    let Some(lease) = state.activity.enter() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let work = async move {
        let _lease = lease;
        cell.get_or_init(|| async move {
            let res = next
                .run(Request::from_parts(parts, Body::from(bytes)))
                .await;
            let code = res.status();
            // 本层只接收路由已经序列化的 JSON 响应。写入已经提交，缓存预算不能把成功改成 500。
            let reply = match to_bytes(res.into_body(), usize::MAX).await {
                Ok(data) => (code, data),
                Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Bytes::from_static(b"{}")),
            };
            state
                .receipts
                .lock()
                .await
                .finish(key, reply.0, reply.1.len());
            reply
        })
        .await
        .clone()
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

#[cfg(test)]
mod tests {
    use super::*;

    fn key(id: usize) -> Arc<Key> {
        Arc::new(([0; 32], "POST".into(), "/write".into(), id.to_string()))
    }

    #[test]
    fn dropping_large_bodies_does_not_repeat_the_operation() {
        let mut cache = Receipts::default();
        let first = cache.reserve(&key(1), [1; 32]).unwrap();
        let waiting = cache.reserve(&key(1), [1; 32]).unwrap();
        let ok = (StatusCode::CREATED, Bytes::from_static(b"{}"));
        cache.finish(key(1), ok.0, MAX_CACHED_BYTES);
        first.set(ok.clone()).unwrap();
        let second = cache.reserve(&key(2), [2; 32]).unwrap();
        cache.finish(key(2), ok.0, ok.1.len());
        second.set(ok.clone()).unwrap();
        assert_eq!(waiting.get(), Some(&ok));
        assert_eq!(
            cache.reserve(&key(1), [1; 32]).unwrap_err().status(),
            StatusCode::CONFLICT
        );
        assert_eq!(cache.reserve(&key(2), [2; 32]).unwrap().get(), Some(&ok));
    }

    #[test]
    fn capacity_never_replaces_an_in_flight_request() {
        let mut cache = Receipts::default();
        let mut active = (0..MAX_ENTRIES)
            .map(|i| cache.reserve(&key(i), [1; 32]).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            cache
                .reserve(&key(MAX_ENTRIES), [1; 32])
                .unwrap_err()
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        // 取消没有提交的生成后释放名额，仍在等待的键保持原身份。
        active.pop();
        let retry = cache.reserve(&key(MAX_ENTRIES), [1; 32]).unwrap();
        assert!(Arc::ptr_eq(
            &active[0],
            &cache.reserve(&key(0), [1; 32]).unwrap()
        ));
        cache.finish(key(MAX_ENTRIES), StatusCode::BAD_REQUEST, 0);
        assert!(!Arc::ptr_eq(
            &retry,
            &cache.reserve(&key(MAX_ENTRIES), [1; 32]).unwrap()
        ));
    }
}
