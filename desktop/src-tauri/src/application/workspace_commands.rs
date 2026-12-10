use std::path::PathBuf;

use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, State};

use super::{error::AppError, state::AppState, task_workspace};
use crate::infrastructure::workspace;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMutationInput {
    name: Option<String>,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusInput {
    cursor: Option<String>,
    diff_path: Option<String>,
    diff_staged: Option<bool>,
    repository: Option<String>,
    root_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryInput {
    cursor: Option<String>,
    repository: Option<String>,
    root_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitInput {
    cursor: Option<String>,
    path: Option<String>,
    repository: Option<String>,
    root_path: String,
    sha: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchMutationInput {
    branch: String,
    expected_snapshot: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitMutationInput {
    action: Option<String>,
    expected_snapshot: String,
    message: Option<String>,
    paths: Vec<String>,
    repository: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushMutationInput {
    expected_snapshot: String,
    repository: Option<String>,
    action: Option<String>,
    remote: Option<String>,
    url: Option<String>,
    branch_name: Option<String>,
    expected_head: Option<String>,
    expected_branch: Option<String>,
}

#[tauri::command(rename_all = "camelCase")]
pub async fn push_project_commits(
    app: AppHandle,
    project_id: String,
    root_path: String,
    input: PushMutationInput,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    // 与其他 Git 操作共用项目/worktree 归属校验，前端不能指定任意仓库目录。
    let (root, _) = project_root(&app, &project_id, &root_path).await?;
    let response = if let Some(action) = input.action.as_deref() {
        workspace::operate_project_remote(
            &root,
            input.repository.as_deref(),
            &input.expected_snapshot,
            workspace::RemoteAction {
                action,
                remote: input.remote.as_deref(),
                url: input.url.as_deref(),
                branch_name: input.branch_name.as_deref(),
                expected_head: input.expected_head.as_deref(),
                expected_branch: input.expected_branch.as_deref(),
            },
        )
        .await
    } else {
        workspace::push_commits(&root, input.repository.as_deref(), &input.expected_snapshot).await
    }
    .map_err(AppError::from)?;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[path = "workspace_project_root.rs"]
mod workspace_project_root;

pub(super) async fn project_root(
    app: &AppHandle,
    project_id: &str,
    root_path: &str,
) -> Result<(PathBuf, String), AppError> {
    let directory = crate::infrastructure::app_data::directory(app)
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let catalog = crate::infrastructure::local_catalog::LocalCatalog::at(&directory)?;
    project_root_from_catalog(&catalog, project_id, root_path).await
}

/// 已持有目录连接的 ACP 用例复用同一授权规则，避免重复创建应用或引擎状态。
pub(super) async fn project_root_from_catalog(
    catalog: &crate::infrastructure::local_catalog::LocalCatalog,
    project_id: &str,
    root_path: &str,
) -> Result<(PathBuf, String), AppError> {
    workspace_project_root::resolve(catalog, project_id, root_path).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn list_project_files(
    app: AppHandle,
    project_id: String,
    root_path: String,
    directory_path: Option<String>,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    state
        .run_cancellable(request_id.as_deref(), async {
            let (root, _) = project_root(&app, &project_id, &root_path).await?;
            let response = workspace::list_project_files(&root, directory_path.as_deref())
                .await
                .map_err(|_| AppError::FilesystemRequestFailed)?;
            serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn search_project_files(
    app: AppHandle,
    project_id: String,
    root_path: String,
    query: String,
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let (root, root_id) = project_root(&app, &project_id, &root_path).await?;
    let response = state
        .project_file_search()
        .search(&root, &root_id, &query, &session_id)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn stop_project_file_search(
    app: AppHandle,
    project_id: String,
    root_path: String,
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    state.project_file_search().cancel(&session_id);
    project_root(&app, &project_id, &root_path).await?;
    Ok(json!({}))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn rename_project_file(
    app: AppHandle,
    project_id: String,
    root_path: String,
    input: FileMutationInput,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let (root, _) = project_root(&app, &project_id, &root_path).await?;
    let name = input.name.ok_or(AppError::FilesystemRequestFailed)?;
    let response = workspace::rename_project_file(&root, &input.path, &name)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    state.project_file_search().invalidate(&root);
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn delete_project_file(
    app: AppHandle,
    project_id: String,
    root_path: String,
    input: FileMutationInput,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let (root, _) = project_root(&app, &project_id, &root_path).await?;
    let response = workspace::delete_project_file(&root, &input.path)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    state.project_file_search().invalidate(&root);
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn read_project_source_file(
    app: AppHandle,
    project_id: String,
    root_path: Option<String>,
    task_id: Option<String>,
    path: String,
    cursor: Option<usize>,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let root = task_workspace::resolve_preview_root(
        Some(
            &crate::infrastructure::app_data::directory(&app)
                .map_err(|_| AppError::FilesystemRequestFailed)?,
        ),
        &project_id,
        task_id.as_deref(),
        root_path.as_deref(),
        &path,
    )
    .await?;
    let relative = task_workspace::relative_preview_path(&root, &path)?;
    let response = workspace::read_source_file(&root, &relative, cursor)
        .await
        .map_err(source_preview_error)?;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

fn source_preview_error(error: workspace::WorkspaceError) -> AppError {
    // 只向预览传回明确的文件缺失状态，其余错误继续使用脱敏后的通用提示。
    match error {
        workspace::WorkspaceError::Io(error) if error.kind() == std::io::ErrorKind::NotFound => {
            AppError::ProjectFileNotFound
        }
        _ => AppError::FilesystemRequestFailed,
    }
}

#[cfg(test)]
mod source_preview_tests {
    use super::*;

    #[tokio::test]
    async fn source_preview_distinguishes_missing_files_from_invalid_text() {
        let root = tempfile::tempdir().unwrap();
        let missing = workspace::read_source_file(root.path(), "missing.sql", None)
            .await
            .map_err(source_preview_error);
        assert!(matches!(missing, Err(AppError::ProjectFileNotFound)));

        std::fs::write(root.path().join("invalid.sql"), [0xff]).unwrap();
        let invalid = workspace::read_source_file(root.path(), "invalid.sql", None)
            .await
            .map_err(source_preview_error);
        assert!(matches!(invalid, Err(AppError::FilesystemRequestFailed)));
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_project_git_status(
    app: AppHandle,
    project_id: String,
    input: GitStatusInput,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    state
        .run_cancellable(request_id.as_deref(), async {
            let (root, _) = project_root(&app, &project_id, &input.root_path).await?;
            let response = if let Some(path) = input.diff_path.as_deref() {
                workspace::get_git_file_status(
                    &root,
                    input.repository.as_deref(),
                    path,
                    input.diff_staged.unwrap_or(false),
                )
                .await
            } else {
                workspace::get_git_status_page(
                    &root,
                    input.repository.as_deref(),
                    input.cursor.as_deref(),
                )
                .await
            }
            .map_err(AppError::from)?;
            serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_project_git_history(
    app: AppHandle,
    project_id: String,
    input: GitHistoryInput,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    state
        .run_cancellable(request_id.as_deref(), async {
            let (root, _) = project_root(&app, &project_id, &input.root_path).await?;
            let response = workspace::get_git_history(
                &root,
                input.repository.as_deref(),
                input.cursor.as_deref(),
            )
            .await
            .map_err(AppError::from)?;
            serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_project_git_commit_files(
    app: AppHandle,
    project_id: String,
    input: GitCommitInput,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    state
        .run_cancellable(request_id.as_deref(), async {
            let (root, _) = project_root(&app, &project_id, &input.root_path).await?;
            let response = workspace::get_commit_files(
                &root,
                input.repository.as_deref(),
                &input.sha,
                input.cursor.as_deref(),
            )
            .await
            .map_err(AppError::from)?;
            serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_project_git_commit_file_diff(
    app: AppHandle,
    project_id: String,
    input: GitCommitInput,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    state
        .run_cancellable(request_id.as_deref(), async {
            let (root, _) = project_root(&app, &project_id, &input.root_path).await?;
            let path = input.path.ok_or(AppError::FilesystemRequestFailed)?;
            let response =
                workspace::get_commit_diff(&root, input.repository.as_deref(), &input.sha, &path)
                    .await
                    .map_err(AppError::from)?;
            serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn switch_project_branch(
    app: AppHandle,
    project_id: String,
    root_path: String,
    input: BranchMutationInput,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let (root, _) = project_root(&app, &project_id, &root_path).await?;
    let response = workspace::switch_branch(&root, None, &input.branch, &input.expected_snapshot)
        .await
        .map_err(AppError::from)?;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn create_project_branch(
    app: AppHandle,
    project_id: String,
    root_path: String,
    input: BranchMutationInput,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let (root, _) = project_root(&app, &project_id, &root_path).await?;
    let response = workspace::create_branch(&root, None, &input.branch, &input.expected_snapshot)
        .await
        .map_err(AppError::from)?;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn list_project_worktrees(
    app: AppHandle,
    project_id: String,
    root_path: String,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let (root, _) = project_root(&app, &project_id, &root_path).await?;
    let response = workspace::list_worktrees(&root, None)
        .await
        .map_err(AppError::from)?;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn generate_commit_message(
    app: AppHandle,
    project_id: String,
    root_path: String,
    input: CommitMutationInput,
    agent_runtime: Option<String>,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    super::application_generation::validate(agent_runtime.as_deref(), request_id.as_deref())?;
    // 在授权和 Git 采集前登记取消，避免准备期间的取消丢失；旧调用行为保持不变。
    state
        .run_cancellable(request_id.as_deref(), async {
            let (root, _) = project_root(&app, &project_id, &root_path).await?;
            let directory = crate::infrastructure::app_data::directory(&app)
                .map_err(|_| AppError::FilesystemRequestFailed)?;
            // 先核对开关，再收集 Git 差异，关闭时也不启动 ACP 宿主。
            let preferences =
                super::application_generation::read_enabled_preferences(&directory, "commit")
                    .await?;
            let context = workspace::prepare_commit_message(
                &root,
                input.repository.as_deref(),
                &input.paths,
                &input.expected_snapshot,
            )
            .await
            .map_err(AppError::from)?;
            let message = super::application_generation::generate(
                &app,
                &state,
                &project_id,
                &root,
                "commit",
                &context.changes,
                preferences,
            )
            .await?;
            Ok(json!({"message":message,"snapshot":context.snapshot}))
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn commit_project_changes(
    app: AppHandle,
    project_id: String,
    root_path: String,
    input: CommitMutationInput,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let (root, _) = project_root(&app, &project_id, &root_path).await?;
    let response = workspace::commit_changes(
        &root,
        input.repository.as_deref(),
        &input.paths,
        input
            .message
            .as_deref()
            .ok_or(AppError::FilesystemRequestFailed)?,
        input
            .action
            .as_deref()
            .ok_or(AppError::FilesystemRequestFailed)?,
        &input.expected_snapshot,
    )
    .await
    .map_err(AppError::from)?;
    serde_json::to_value(response).map_err(|_| AppError::FilesystemRequestFailed)
}
