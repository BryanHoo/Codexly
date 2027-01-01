//! 只在通过本地握手的路由上安装。任何 TCP 入口（包括已配对的客户端）都不能访问原生设置。
use super::*;
use axum::extract::{
    Multipart, Path,
    multipart::Field,
    ws::{Message, WebSocketUpgrade},
};
use codexly_service::{
    app_storage::{
        self as storage, AppStorageError, CustomBackgroundInput, CustomBackgroundMetadata,
    },
    local_catalog::sidebar,
    temporary_workspace_settings::{self as temporary, TemporaryWorkspaceSettings},
};
use std::{collections::BTreeMap, time::Duration};

pub fn routes(state: App) -> Router {
    Router::new()
        .route("/v1/system/events", get(events))
        .route("/v1/system/terminal-root", post(terminal_root))
        .route(
            "/v1/system/temporary-workspace",
            get(read_root).put(save_root),
        )
        .route(
            "/v1/system/preferences",
            get(preferences).post(import).put(save),
        )
        .route("/v1/system/backgrounds", get(backgrounds).post(update))
        .route("/v1/system/backgrounds/{id}", get(image))
        // 仅主窗口上传原生壁纸或首次导入。整个批次、单张图片和偏好各有独立上限。
        .layer(DefaultBodyLimit::max(256 * 1024 * 1024))
        .with_state(state)
}

fn failure(_: impl std::fmt::Display) -> Response {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "FILESYSTEM_REQUEST_FAILED",
        "Storage unavailable",
    )
}
fn storage_error(err: AppStorageError) -> Response {
    match err {
        AppStorageError::InvalidData => invalid(),
        _ => failure(err),
    }
}

type Preferences = BTreeMap<String, String>;
async fn preferences(State(s): State<App>) -> Result<Json<Option<Preferences>>, Response> {
    storage::read_existing_preferences(&s.config.application_directory)
        .await
        .map(Json)
        .map_err(storage_error)
}
async fn read_field(mut field: Field<'_>, name: &str, limit: usize) -> Result<Vec<u8>, Response> {
    if field.name() != Some(name) {
        return Err(invalid());
    }
    let mut data = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(|_| invalid())? {
        if chunk.len() > limit - data.len() {
            return Err(invalid());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

async fn batch<T: serde::de::DeserializeOwned>(
    mut form: Multipart,
    field: &str,
) -> Result<(T, Vec<CustomBackgroundInput>), Response> {
    let header = form
        .next_field()
        .await
        .map_err(|_| invalid())?
        .ok_or_else(invalid)?;
    // 持久层按解码后的键值计量。JSON 的控制字符最多转义为六字节，传输限额应保留这部分开销。
    let header = read_field(header, field, 6 * storage::MAX_TOTAL_PREFERENCE_BYTES).await?;
    let values = serde_json::from_slice(&header).map_err(|_| invalid())?;
    // 元数据与原始图片成对传送。完整解析后再进入同一存储事务，缺帧或超限不会执行删除。
    let mut images = Vec::new();
    while let Some(metadata) = form.next_field().await.map_err(|_| invalid())? {
        let metadata: CustomBackgroundMetadata =
            serde_json::from_slice(&read_field(metadata, "metadata", 4096).await?)
                .map_err(|_| invalid())?;
        let image = form
            .next_field()
            .await
            .map_err(|_| invalid())?
            .ok_or_else(invalid)?;
        if image.file_name() != Some(metadata.id.as_str()) {
            return Err(invalid());
        }
        let bytes = read_field(image, "image", storage::MAX_BACKGROUND_BYTES).await?;
        images.push(CustomBackgroundInput { metadata, bytes });
    }
    Ok((values, images))
}

async fn import(State(s): State<App>, form: Multipart) -> Result<Json<bool>, Response> {
    let (preferences, backgrounds) = batch(form, "preferences").await?;
    storage::initialize_storage(&s.config.application_directory, preferences, backgrounds)
        .await
        .map(Json)
        .map_err(storage_error)
}
async fn save(
    State(s): State<App>,
    Json(updates): Json<BTreeMap<String, Option<String>>>,
) -> Result<Json<()>, Response> {
    storage::update_preferences(&s.config.application_directory, updates)
        .await
        .map(Json)
        .map_err(storage_error)
}
async fn backgrounds(State(s): State<App>) -> Result<impl IntoResponse, Response> {
    storage::list_custom_backgrounds(&s.config.application_directory)
        .await
        .map(Json)
        .map_err(storage_error)
}
async fn update(State(s): State<App>, form: Multipart) -> Result<Json<()>, Response> {
    let (deleted, images) = batch::<Vec<String>>(form, "deletedIds").await?;
    storage::update_custom_backgrounds(&s.config.application_directory, &deleted, images)
        .await
        .map(Json)
        .map_err(storage_error)
}
async fn image(State(s): State<App>, Path(id): Path<String>) -> Result<Response, Response> {
    let (mime, bytes) = storage::background_image(&s.config.application_directory, &id)
        .await
        .map_err(storage_error)?;
    Ok((
        [
            ("content-type", mime.as_str()),
            ("x-content-type-options", "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

async fn read_root(State(s): State<App>) -> Result<Json<TemporaryWorkspaceSettings>, Response> {
    let root_path = temporary::read_root(&s.config.application_directory)
        .await
        .map_err(failure)?;
    Ok(Json(TemporaryWorkspaceSettings { root_path }))
}
async fn save_root(
    State(s): State<App>,
    Json(input): Json<TemporaryWorkspaceSettings>,
) -> Result<impl IntoResponse, Response> {
    let result = temporary::save_root(&s.config.application_directory, &input.root_path)
        .await
        .map_err(failure)?;
    Ok(Json(
        result.map(|root_path| TemporaryWorkspaceSettings { root_path }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TerminalRoot {
    project_id: String,
    root_id: String,
    root_path: Option<String>,
}
async fn terminal_root(
    State(s): State<App>,
    Json(input): Json<TerminalRoot>,
) -> Result<Json<PathBuf>, Response> {
    let id = &input.project_id;
    // 草稿、已关联任务和普通项目都在后台解出真实目录，不能直接接受前端传来的 cwd。
    let path = if let Some(path) = input.root_path {
        path
    } else if let Some(task) = input.root_id.strip_prefix("worktree:") {
        let task = s
            .catalog
            .owned_task(id, task)
            .await
            .map_err(catalog::failure)?;
        task["cwd"].as_str().ok_or_else(invalid)?.to_owned()
    } else {
        let row = s
            .catalog
            .call("project.read", json!({"id":id}))
            .await
            .map_err(catalog::failure)?;
        let project = sidebar::map_project(&row).map_err(catalog::failure)?;
        project
            .roots
            .into_iter()
            .find(|r| r.id == input.root_id)
            .ok_or_else(invalid)?
            .path
    };
    workspace::authorized_root(&s, id, &path).await.map(Json)
}

impl Backend {
    pub fn activity_changed(&self) {
        let _ = self.events.send(json!({"type":"task-activity.changed"}));
        let _ = self.native_events.send(Value::Null);
    }
}

// 只保留系统通知所需字段。原始问题、审批参数和命令输出不能进入通知队列。
pub fn notification(event: &Value) -> Option<Value> {
    let payload = &event["payload"];
    let fields = match event["type"].as_str()? {
        "task.removed" | "turn.started" => Value::Null,
        "pending_request.created" | "pending_request.resolved" | "pending_request.expired" => {
            json!({"request":{"requestId":payload["request"]["requestId"],"type":payload["request"]["type"]}})
        }
        "provider.error" if payload["willRetry"] == false => {
            json!({"willRetry":false,"message":payload["message"].as_str()?.chars().take(2048).collect::<String>()})
        }
        "turn.completed" => {
            json!({"turn":{"status":payload["turn"]["status"],"stopReason":payload["turn"]["stopReason"]}})
        }
        "item.completed" if codexly_service::task_activity::async_questions::is_question(event) => {
            json!({"item":{"id":payload["item"]["id"],"role":"assistant","type":"message","questions":[{}]}})
        }
        _ => return None,
    };
    Some(
        json!({"type":event["type"],"taskId":event["taskId"].as_str()?,"turnId":event["turnId"],"payload":fields}),
    )
}

async fn events(State(s): State<App>, ws: WebSocketUpgrade) -> Response {
    let Some(lease) = s.activity.enter() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let mut changes = s.native_events.subscribe();
    ws.max_message_size(65536)
        .max_frame_size(65536)
        .on_upgrade(move |mut socket| async move {
            let _lease = lease;
            let mut heartbeat = access::Heartbeat::new();
            let mut next = Value::Null;
            loop {
                // 先订阅再取快照。慢客户端落后时关闭连接，重连只投影当前状态，不重发旧通知。
                if next.is_null() {
                    next = s.streams.activities().await;
                }
                let send = socket.send(Message::Text(next.to_string().into()));
                if !matches!(
                    tokio::time::timeout(Duration::from_secs(30), send).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
                let Some(change) = heartbeat.wait(&mut socket, changes.recv()).await else {
                    break;
                };
                next = change;
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_notifications_exclude_agent_content() {
        let event = json!({"type":"pending_request.created","taskId":"a","payload":{"request":{"requestId":"r","type":"command","command":"secret"}}});
        let notice = notification(&event).unwrap();
        assert_eq!(notice["payload"]["request"]["requestId"], "r");
        assert!(!notice.to_string().contains("secret"));
        assert!(notification(&json!({"type":"message.delta","taskId":"t"})).is_none());
    }
}
