use super::{error::AppError, sidebar_commands::local_catalog, state::AppState};
use serde_json::{Value, json};
use tauri::{AppHandle, State};

#[tauri::command(rename_all = "camelCase")]
pub async fn list_completed_tasks(
    app: AppHandle,
    input: Value,
    request_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    state
        .run_cancellable(request_id.as_deref(), async {
            Ok(local_catalog(&app)?.completed_tasks(&input).await?)
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn delete_archived_tasks(
    app: AppHandle,
    project_id: String,
    input: Value,
) -> Result<Value, AppError> {
    let catalog = local_catalog(&app)?;
    // 复用单项删除的宿主授权、事件和临时目录回收，不能从前端接收待删除 ID 列表。
    let (deleted, failed) =
        super::acp_task_management::delete_archived(&catalog, &project_id, &input, |_, params| {
            let request = super::acp_task_commands::acp_task_request(
                app.clone(),
                project_id.clone(),
                "task.delete".into(),
                params,
                None,
            );
            async move { request.await.is_ok() }
        })
        .await?;
    Ok(json!({"deletedIds":deleted,"failedCount":failed}))
}
