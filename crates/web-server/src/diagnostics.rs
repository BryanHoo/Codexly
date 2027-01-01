use super::*;
use axum::{body::Bytes, extract::Path, http::HeaderMap};
use std::{
    collections::{HashMap, VecDeque},
    io::{Cursor, Write},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use zip::{ZipWriter, write::SimpleFileOptions};

struct Archive {
    policy: [u8; 32],
    owner: Option<String>,
    name: String,
    content: Bytes,
}

struct Content {
    bytes: Vec<u8>,
    _slot: OwnedSemaphorePermit,
}
impl AsRef<[u8]> for Content {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

#[derive(Default)]
struct Logs {
    entries: VecDeque<(Option<[u8; 32]>, String)>,
    dropped: u64,
    size: usize,
}

pub struct Diagnostics {
    started: Instant,
    salt: uuid::Uuid,
    slots: Arc<Semaphore>,
    files: Mutex<HashMap<String, Archive>>,
    logs: Mutex<Logs>,
}
impl Default for Diagnostics {
    fn default() -> Self {
        Self {
            started: Instant::now(),
            salt: uuid::Uuid::new_v4(),
            slots: Arc::new(Semaphore::new(2)),
            files: Mutex::default(),
            logs: Mutex::default(),
        }
    }
}
impl Diagnostics {
    pub async fn record(&self, policy: Option<[u8; 32]>, mut entry: Value) {
        // 入口日志只保存路由模板。宿主故障属于后台全局状态，写入前将标识转为进程内引用。
        if policy.is_none()
            && let Some(fields) = entry.as_object_mut()
        {
            for (key, field) in [
                ("projectId", "projectRef"),
                ("taskId", "taskRef"),
                ("turnId", "turnRef"),
            ] {
                if let Some(Value::String(value)) = fields.remove(key) {
                    let reference = codexly_service::encoding::diagnostic_reference(
                        self.salt.as_bytes(),
                        key,
                        &value,
                    );
                    fields.insert(field.to_owned(), Value::String(reference));
                }
            }
        }
        let line = entry.to_string();
        let mut logs = self.logs.lock().await;
        if line.len() > 16384 {
            logs.dropped += 1;
            return;
        }
        logs.size += line.len();
        logs.entries.push_back((policy, line));
        while logs.entries.len() > 2000 || logs.size > 2 * 1024 * 1024 {
            if let Some((_, old)) = logs.entries.pop_front() {
                logs.size -= old.len();
                logs.dropped += 1;
            }
        }
    }
}

pub fn platform() -> (&'static str, &'static str) {
    // v1 沿用 Node 平台名，但进程架构和系统由实际运行的原生程序决定。
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    (platform, arch)
}
pub async fn snapshot(State(state): State<App>) -> Json<Value> {
    let (platform, arch) = platform();
    let logs = state.diagnostics.logs.lock().await;
    // 不同访问策略的请求记录互不可见。全局故障即使已去标识也只向不限目录的连接提供。
    let entries: Vec<_> = logs
        .entries
        .iter()
        .filter_map(|(policy, line)| match policy {
            Some(scope) => (*scope == state.policy).then_some(line),
            None => state.config.workspace_roots.is_empty().then_some(line),
        })
        .collect();
    Json(
        json!({"version":1,"exportedAt":jiff::Timestamp::now().to_string(),
        "runtime":{"nodeVersion":state.config.node_version.as_deref().unwrap_or("unknown"),"arch":arch,
            "platform":platform, "uptimeSeconds":state.diagnostics.started.elapsed().as_secs_f64(),
            "memoryBytes":memory_stats::memory_stats().map_or(0, |m|m.physical_mem)},
        "logs":entries,"droppedEntries":logs.dropped}),
    )
}

fn build(application: String, slot: OwnedSemaphorePermit) -> zip::result::ZipResult<Bytes> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::with_capacity(application.len() + 512)));
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("application.json", options)?;
    zip.write_all(application.as_bytes())?;
    zip.start_file("manifest.json", options)?;
    zip.write_all(br#"{"version":1,"runtime":"acp"}"#)?;
    // 容量租约随最后一份响应缓冲区释放，包括慢连接、取消和超时清理。
    Ok(Bytes::from_owner(Content {
        bytes: zip.finish()?.into_inner(),
        _slot: slot,
    }))
}
pub async fn archive(
    State(state): State<App>,
    headers: HeaderMap,
    input: Input,
) -> Result<Json<Value>, Response> {
    let Json(mut body) = input.map_err(|_| invalid())?;
    if body.as_object().is_none_or(|o| o.len() != 1) {
        return Err(invalid());
    }
    let Value::String(application) = body["application"].take() else {
        return Err(invalid());
    };
    if application.chars().count() > 8 * 1024 * 1024 {
        return Err(invalid());
    }
    let slot = state
        .diagnostics
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({"message":"Diagnostic export capacity reached"})),
            )
                .into_response()
        })?;
    let content = tokio::task::spawn_blocking(move || build(application, slot))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"message":"Diagnostic export failed"})),
            )
                .into_response()
        })?;
    let id = uuid::Uuid::new_v4().to_string();
    let name = format!(
        "codexly-diagnostics-web-{}.zip",
        jiff::Timestamp::now().as_millisecond()
    );
    let owner = access::cookie(&headers).map(str::to_owned);
    state.diagnostics.files.lock().await.insert(
        id.clone(),
        Archive {
            policy: state.policy,
            owner,
            name: name.clone(),
            content,
        },
    );
    let response = Json(json!({"downloadId":id,"fileName":name}));
    let files = Arc::downgrade(&state.diagnostics);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(300)).await;
        if let Some(files) = files.upgrade() {
            files.files.lock().await.remove(&id);
        }
    });
    Ok(response)
}
pub async fn download(
    State(state): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if uuid::Uuid::parse_str(&id).is_err() {
        return invalid();
    }
    // 同一临界区内检查所属会话并领取，其他会话不能消耗令牌。
    let mut files = state.diagnostics.files.lock().await;
    if files
        .get(&id)
        .is_some_and(|f| f.policy == state.policy && f.owner.as_deref() == access::cookie(&headers))
        && let Some(file) = files.remove(&id)
    {
        return (
            [
                ("content-type", "application/zip".to_string()),
                (
                    "content-disposition",
                    format!("attachment; filename=\"{}\"", file.name),
                ),
            ],
            file.content,
        )
            .into_response();
    }
    StatusCode::NOT_FOUND.into_response()
}
