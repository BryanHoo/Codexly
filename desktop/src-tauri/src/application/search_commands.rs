use super::{error::AppError, state::AppState};
use crate::{
    domain::search::{SearchOccurrencesPage, TaskSearchInput, TaskSearchPage},
    infrastructure::local_catalog::LocalCatalog,
};
use serde_json::{Value, json};
use tauri::{AppHandle, State};

use codexly_service::{acp_workspace::Access, catalog_search, local_catalog::CatalogError};

#[tauri::command(rename_all = "camelCase")]
pub async fn search_tasks(
    app: AppHandle,
    input: TaskSearchInput,
    request_id: Option<String>,
    agent_runtime: Option<String>,
    state: State<'_, AppState>,
) -> Result<TaskSearchPage, AppError> {
    require_acp(agent_runtime.as_deref())?;
    state
        .run_cancellable(request_id.as_deref(), async {
            let directory = crate::infrastructure::app_data::directory(&app)
                .map_err(|_| AppError::FilesystemRequestFailed)?;
            let catalog = &LocalCatalog::at(&directory)?;
            let access = &Access::Managed(&directory);
            let (app, state) = (&app, &*state);
            catalog_search::search(catalog, input, |task, query| async move {
                let id = task["id"].as_str().ok_or(CatalogError::InvalidMessage)?;
                let (scope, _) = access
                    .task(catalog, &task)
                    .await
                    .map_err(|_| CatalogError::StateUnavailable)?;
                occurrences(app, state, id, scope, query, None, 1)
                    .await
                    .map_err(|_| CatalogError::StateUnavailable)
            })
            .await
            .map_err(AppError::from)
        })
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn search_task_occurrences(
    app: AppHandle,
    task_id: String,
    query: String,
    cursor: Option<String>,
    request_id: Option<String>,
    agent_runtime: Option<String>,
    state: State<'_, AppState>,
) -> Result<SearchOccurrencesPage, AppError> {
    require_acp(agent_runtime.as_deref())?;
    catalog_search::validate_query(&query, cursor.as_deref())?;
    state
        .run_cancellable(request_id.as_deref(), async {
            let directory = crate::infrastructure::app_data::directory(&app)
                .map_err(|_| AppError::FilesystemRequestFailed)?;
            let catalog = &LocalCatalog::at(&directory)?;
            let access = &Access::Managed(&directory);
            let task = catalog.call("task.read", json!({"id":task_id})).await?;
            let (scope, _) = access.task(catalog, &task).await?;
            occurrences(&app, &state, &task_id, scope, query, cursor, 30).await
        })
        .await
}

async fn occurrences(
    app: &AppHandle,
    state: &AppState,
    id: &str,
    scope: Value,
    query: String,
    cursor: Option<String>,
    limit: usize,
) -> Result<SearchOccurrencesPage, AppError> {
    // 任务目录决定作用域，前端只选择协议；两种引擎共用同一个 ACP 摘要实现。
    let mut input = json!({"query":query});
    if let Some(cursor) = cursor {
        input["cursor"] = json!(cursor);
    }
    let result = state
        .acp
        .host
        .request(
            app,
            "search.occurrences",
            Some(scope),
            json!({"taskId":id,"input":input,"limit":limit}),
        )
        .await?;
    serde_json::from_value(result).map_err(|_| AppError::Acp("Invalid ACP search response".into()))
}

pub(super) fn require_acp(runtime: Option<&str>) -> Result<(), AppError> {
    match runtime {
        None | Some("acp") => Ok(()),
        Some(_) => Err(AppError::Acp("Unknown agent runtime".into())),
    }
}
