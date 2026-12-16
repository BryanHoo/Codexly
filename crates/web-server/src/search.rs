use super::*;
use axum::extract::{Path, Query};
use codexly_service::{
    catalog_search,
    local_catalog::CatalogError,
    search::{SearchOccurrencesPage, TaskSearchInput, TaskSearchPage},
};
use std::collections::HashMap;

pub async fn tasks(
    State(state): State<App>,
    input: Result<Query<TaskSearchInput>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<TaskSearchPage>, Response> {
    let Query(input) = input.map_err(|_| invalid())?;
    if input.kind.is_none() {
        return Err(invalid());
    }
    // 标题只查本地目录。历史搜索沿用桌面并发上限，单个引擎失败仍返回其他命中。
    let state = state.as_ref();
    catalog_search::search(&state.catalog, input, |task, query| async move {
        let id = task["projectId"].as_str().unwrap_or("temporary");
        let task_id = task["id"].as_str().ok_or(CatalogError::InvalidMessage)?;
        lookup(state, id, task_id, json!({"query":query}), 1)
            .await
            .map_err(|_| CatalogError::StateUnavailable)
    })
    .await
    .map(Json)
    .map_err(|e| match e {
        CatalogError::InvalidMessage => invalid(),
        _ => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROVIDER_ERROR",
            "Task search unavailable",
        ),
    })
}

pub async fn occurrences(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<SearchOccurrencesPage>, Response> {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    if q.keys().any(|k| !matches!(k.as_str(), "query" | "cursor"))
        || q.get("query")
            .is_none_or(|v| v.trim().is_empty() || v.encode_utf16().count() > 1024)
        || q.get("cursor")
            .is_some_and(|v| v.is_empty() || v.encode_utf16().count() > 8192)
    {
        return Err(invalid());
    }
    lookup(&state, id, &path["task"], json!(q), 30)
        .await
        .map(Json)
}

async fn lookup(
    state: &Server,
    id: &str,
    task: &str,
    input: Value,
    limit: u8,
) -> Result<SearchOccurrencesPage, Response> {
    let scope = tasks::scope(state, id, task).await?;
    let result = host::call(
        state,
        "search.occurrences",
        json!({"taskId":task,"input":input,"limit":limit}),
        scope,
    )
    .await?;
    serde_json::from_value(result).map_err(|_| {
        error(
            StatusCode::BAD_GATEWAY,
            "PROVIDER_ERROR",
            "Invalid ACP search response",
        )
    })
}
