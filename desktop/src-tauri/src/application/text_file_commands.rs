use super::{error::AppError, state::AppState, task_workspace};
use crate::infrastructure::workspace;
use serde_json::Value;
use tauri::{AppHandle, State};

async fn editor_file(
    app: &AppHandle,
    project_id: &str,
    root: Option<&str>,
    path: &str,
) -> Result<workspace::UserFile, AppError> {
    // 已指定项目时保留目录授权；独立聊天链接必须能在没有项目根的情况下定位。
    if let Some(root) = root
        && project_id != task_workspace::TEMPORARY_PROJECT_ID
    {
        let (base, _) = super::workspace_commands::project_root(app, project_id, root).await?;
        let target = workspace::resolve_user_path(&base, path, false).await?;
        let data = crate::infrastructure::app_data::directory(app)
            .map_err(|_| AppError::FilesystemRequestFailed)?;
        workspace::check_user_target(&target, &data, false).await?;
        return Ok(workspace::UserFile::new(Some(&base), &target)?);
    }
    let target = task_workspace::preview_target(app, project_id, None, root, path).await?;
    Ok(workspace::UserFile::new(None, &target)?)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn read_project_text_file_revision(
    app: AppHandle,
    project_id: String,
    root_path: Option<String>,
    path: String,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let file = editor_file(&app, &project_id, root_path.as_deref(), &path).await?;
    let response = tokio::task::spawn_blocking(move || file.revision())
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)??;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn read_project_text_file(
    app: AppHandle,
    project_id: String,
    root_path: Option<String>,
    path: String,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let file = editor_file(&app, &project_id, root_path.as_deref(), &path).await?;
    // 有界文件读取与哈希在阻塞线程执行，避免阻塞 Tauri 的异步命令调度。
    let response = tokio::task::spawn_blocking(move || file.read())
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)??;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn save_project_text_file(
    app: AppHandle,
    project_id: String,
    root_path: Option<String>,
    input: workspace::SaveTextInput,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let file = editor_file(&app, &project_id, root_path.as_deref(), &input.path).await?;
    let response = tokio::task::spawn_blocking(move || file.save(input))
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)??;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}
