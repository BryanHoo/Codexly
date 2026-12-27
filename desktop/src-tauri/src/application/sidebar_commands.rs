use crate::infrastructure::local_catalog::{LocalCatalog, sidebar::map_task};
use serde_json::json;
use tauri::{AppHandle, State};

use super::{error::AppError, state::AppState};
use crate::domain::sidebar::{
    AgentTaskMutationResponse, AgentTaskPage, ListTasksInput, ProjectMutationResponse, ProjectPage,
    RemoveProjectResponse,
};

#[tauri::command]
pub async fn list_projects(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ProjectPage, AppError> {
    let response = local_catalog(&app)?.project_page().await?;
    state.remember_project_page(&response).await;
    Ok(response)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn add_project(
    app: AppHandle,
    root_paths: Vec<String>,
    relink_project_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<ProjectMutationResponse, AppError> {
    let catalog = local_catalog(&app)?;
    let project = if let Some(id) = relink_project_id {
        let [path] = root_paths.as_slice() else {
            return Err(AppError::FilesystemRequestFailed);
        };
        let target = tokio::fs::canonicalize(path)
            .await
            .map_err(|_| AppError::FilesystemRequestFailed)?;
        let current = catalog.call("project.read", json!({"id":id})).await?;
        let project = catalog.relink_project(&current, &target).await?;
        state.acp.host.release_project(&app, &id).await;
        project
    } else {
        catalog.add_project(root_paths).await?
    };
    let response = ProjectMutationResponse { project };
    state.remember_project(&response.project).await;
    Ok(response)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn rename_project(
    app: AppHandle,
    project_id: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<ProjectMutationResponse, AppError> {
    let response = ProjectMutationResponse {
        project: local_catalog(&app)?
            .rename_project(&project_id, &name)
            .await?,
    };
    state.remember_project(&response.project).await;
    Ok(response)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn remove_project(
    app: AppHandle,
    permanent: Option<bool>,
    project_id: String,
    state: State<'_, AppState>,
) -> Result<RemoveProjectResponse, AppError> {
    let removed = local_catalog(&app)?
        .call(
            "project.remove",
            json!({"id":project_id, "permanent":permanent}),
        )
        .await?;
    // 其他窗口已移除时，不得误清理仍属于隐藏项目的本地设置和提示词。
    if removed != true {
        return Err(crate::infrastructure::local_catalog::CatalogError::InvalidMessage.into());
    }
    let response = RemoveProjectResponse {
        project_id: project_id.clone(),
        status: "removed",
    };
    // 项目删除已成功，必须先使终端失效并回收；后续 settings 失败不能留下运行中的 PTY。
    state.terminals.invalidate_project(&project_id);
    let terminals = state.terminals.clone();
    let terminal_project = project_id.clone();
    let cleanup =
        tauri::async_runtime::spawn_blocking(move || terminals.close_project(&terminal_project));
    state.acp.host.release_project(&app, &project_id).await;
    cleanup
        .await
        .map_err(|_| crate::domain::project_terminal::TerminalError::CleanupFailed)??;
    if permanent == Some(true) {
        super::terminal_project::remove_preferences(&app, &project_id).await?;
    }
    state.forget_project_activity(&project_id).await;
    Ok(response)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn reorder_projects(
    app: AppHandle,
    project_ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<ProjectPage, AppError> {
    let catalog = local_catalog(&app)?;
    catalog
        .call("project.reorder", json!({"ids":project_ids}))
        .await?;
    let response = catalog.project_page().await?;
    state.remember_project_page(&response).await;
    Ok(response)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn list_tasks(
    app: AppHandle,
    input: ListTasksInput,
    full: Option<bool>,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<AgentTaskPage, AppError> {
    state
        .run_cancellable(request_id.as_deref(), async {
            let project_id = input.project_id.clone();
            let catalog = local_catalog(&app)?;
            let response = if full == Some(true) {
                AgentTaskPage {
                    data: catalog.task_catalog(input).await?,
                    next_cursor: None,
                }
            } else {
                catalog.task_page(input).await?
            };
            state
                .remember_task_metadata(
                    &project_id,
                    response
                        .data
                        .iter()
                        .map(|task| (task.id.as_str(), task.title.as_str())),
                )
                .await;
            Ok(response)
        })
        .await
}

pub use super::pending_resolution::resolve_pending_request;

#[tauri::command(rename_all = "camelCase")]
pub async fn rename_task(
    app: AppHandle,
    project_id: String,
    task_id: String,
    title: String,
    state: State<'_, AppState>,
) -> Result<AgentTaskMutationResponse, AppError> {
    let catalog = local_catalog(&app)?;
    catalog.owned_task(&project_id, &task_id).await?;
    let response = AgentTaskMutationResponse {
        task: map_task(
            &catalog
                .call("task.patch", json!({"id":task_id,"title":title}))
                .await?,
        )?,
    };
    state
        .remember_task_metadata(
            &project_id,
            [(response.task.id.as_str(), response.task.title.as_str())],
        )
        .await;
    state
        .publish_catalog_task_change(&app, &project_id, &response.task.id, None)
        .await;
    Ok(response)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn pin_task(
    app: AppHandle,
    project_id: String,
    task_id: String,
    pinned: bool,
    state: State<'_, AppState>,
) -> Result<AgentTaskMutationResponse, AppError> {
    let catalog = local_catalog(&app)?;
    catalog.owned_task(&project_id, &task_id).await?;
    let response = AgentTaskMutationResponse {
        task: map_task(
            &catalog
                .call("task.patch", json!({"id":task_id,"pinned":pinned}))
                .await?,
        )?,
    };
    state
        .remember_task_metadata(
            &project_id,
            [(response.task.id.as_str(), response.task.title.as_str())],
        )
        .await;
    state
        .publish_catalog_task_change(&app, &project_id, &response.task.id, None)
        .await;
    Ok(response)
}

fn app_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, AppError> {
    crate::infrastructure::app_data::directory(app).map_err(|_| AppError::FilesystemRequestFailed)
}

pub(super) fn local_catalog(app: &AppHandle) -> Result<LocalCatalog, AppError> {
    Ok(LocalCatalog::at(&app_data_dir(app)?)?)
}
