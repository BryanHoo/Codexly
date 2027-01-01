use super::*;
use axum::http::HeaderMap;
#[cfg(test)]
use codexly_service::acp_workspace::allowed_missing_worktree;
use codexly_service::local_catalog::CatalogError;
use codexly_service::workspace::allowed_in;

pub fn failure(e: CatalogError) -> Response {
    match e {
        CatalogError::InvalidMessage => invalid(),
        CatalogError::ProjectNotFound => error(
            StatusCode::NOT_FOUND,
            "PROJECT_NOT_FOUND",
            "Project not found",
        ),
        CatalogError::ProjectNameChanged
        | CatalogError::ProjectPathInUse
        | CatalogError::ProjectRootChanged
        | CatalogError::SavedPromptChanged => {
            error(StatusCode::CONFLICT, &e.to_string(), &e.to_string())
        }
        CatalogError::TaskRunning => error(StatusCode::CONFLICT, "TASK_RUNNING", &e.to_string()),
        CatalogError::DuplicatePrompt => {
            (StatusCode::CONFLICT, Json(json!({"message":"duplicate"}))).into_response()
        }
        _ => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            "Internal server error",
        ),
    }
}

pub async fn prompts(State(state): State<App>, input: Input) -> Response {
    let input = match input {
        Ok(Json(input)) => input,
        Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            return error(e.status(), "INVALID_REQUEST", "Request is too large");
        }
        _ => return invalid(),
    };
    // 授权来自当前入口，不允许调用方自行指定可见项目。全量入口同时兼容旧库中的离线项目。
    let scope = if state.config.workspace_roots.is_empty() {
        None
    } else {
        match visibility::projects(&state).await {
            Ok(page) => Some(page),
            Err(e) => return failure(e),
        }
    };
    match state.catalog.sync_saved_prompts(input, scope).await {
        Ok(value) => Json(value).into_response(),
        Err(CatalogError::ProjectNotFound) => workspace::outside_workspace(),
        Err(e) => failure(e),
    }
}

pub async fn projects(State(state): State<App>) -> Response {
    match visibility::projects(&state).await {
        Ok(page) => Json(page).into_response(),
        Err(e) => failure(e),
    }
}
pub async fn add(State(state): State<App>, headers: HeaderMap, input: Input) -> Response {
    register(state, headers, input, None).await
}
pub async fn relink(
    State(state): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
    input: Input,
) -> Response {
    register(state, headers, input, Some(id)).await
}
// 身份和路径来自后台。新客户端另传打开弹窗时的根标识与名称，用于识别过期操作。
async fn project_for_update(state: &Server, id: &str, input: &Value) -> Result<Value, Response> {
    let row = state
        .catalog
        .call("project.read", json!({"id":id}))
        .await
        .map_err(failure)?;
    let path = row["path"].as_str().ok_or_else(missing)?;
    if !visibility::root(state, path).await {
        return Err(workspace::outside_workspace());
    }
    if let Some(root) = input.get("expectedRootId") {
        let path = codexly_service::local_catalog::project_path(std::path::Path::new(path));
        if root
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 64)
            .ok_or_else(invalid)?
            != codexly_service::project_root::root_id(&path)
        {
            return Err(failure(CatalogError::ProjectRootChanged));
        }
    }
    if let Some(name) = input.get("expectedName") {
        if name.as_str().is_none_or(str::is_empty) {
            return Err(invalid());
        }
        if *name != row["name"] {
            return Err(failure(CatalogError::ProjectNameChanged));
        }
    }
    Ok(row)
}

async fn register(
    state: App,
    headers: HeaderMap,
    input: Input,
    relink: Option<String>,
) -> Response {
    let Ok(Json(input)) = input else {
        return invalid();
    };
    let Some(roots) = input["roots"].as_array().filter(|a| a.len() == 1) else {
        return invalid();
    };
    let Some(path) = roots[0]["path"].as_str() else {
        return invalid();
    };
    if !std::path::Path::new(path).is_absolute() || !headers.contains_key("idempotency-key") {
        return invalid();
    }
    let Ok(path) = tokio::fs::canonicalize(path).await else {
        return invalid();
    };
    if !allowed(&state, &path).await {
        return invalid();
    }
    let result = if let Some(id) = &relink {
        let row = match project_for_update(&state, id, &input).await {
            Ok(row) => row,
            Err(response) => return response,
        };
        state.catalog.relink_project(&row, &path).await
    } else {
        state
            .catalog
            .add_project(vec![codexly_service::local_catalog::project_path(&path)])
            .await
    };
    let project = match result {
        Ok(p) => p,
        Err(e) => return failure(e),
    };
    if let Some(id) = relink {
        host::release_project(&state, &id).await;
    }
    match visibility::projects(&state).await {
        Ok(page) => Json(json!({"project":project,"projects":page})).into_response(),
        Err(e) => failure(e),
    }
}
pub async fn preferences(State(state): State<App>) -> Response {
    match state.catalog.preferences().await {
        Ok(value) => Json(value).into_response(),
        Err(e) => failure(e),
    }
}
pub async fn patch(State(state): State<App>, headers: HeaderMap, input: Input) -> Response {
    let Ok(Json(changes)) = input else {
        return invalid();
    };
    if headers
        .get("idempotency-key")
        .is_none_or(|s| s.is_empty() || s.len() > 256)
    {
        return invalid();
    }
    match state.catalog.patch_preferences(changes).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => failure(e),
    }
}

use axum::extract::{Path, Query};
use codexly_service::sidebar::ListTasksInput;
use std::collections::HashMap;
type Params = HashMap<String, String>;

pub fn scope(params: &Params) -> Option<&str> {
    match params.get("id").map(String::as_str) {
        Some("temporary") => None,
        Some(id) => Some(id),
        None => Some("temporary"),
    }
}
pub async fn session(State(state): State<App>, Path(params): Path<Params>) -> Response {
    let Some(id) = scope(&params) else {
        return missing();
    };
    match state.catalog.owned_task(id, &params["task"]).await {
        Ok(task) => {
            Json(json!({"sessionId":task["sessionId"].as_str().filter(|id|!id.is_empty())}))
                .into_response()
        }
        Err(CatalogError::InvalidMessage) => {
            error(StatusCode::NOT_FOUND, "TASK_NOT_FOUND", "Task not found")
        }
        Err(e) => failure(e),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Filters {
    archived: Option<bool>,
    completed: Option<bool>,
    pinned: Option<bool>,
    engines: Option<String>,
    cursor: Option<String>,
    limit: Option<u32>,
    search_term: Option<String>,
}

pub async fn tasks(
    State(state): State<App>,
    Path(params): Path<Params>,
    uri: axum::http::Uri,
    Query(filters): Query<Filters>,
) -> Response {
    let Some(id) = scope(&params) else {
        return missing();
    };
    let full = uri.path().ends_with("/catalog");
    match page(&state, id, filters, full).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => failure(e),
    }
}

pub async fn after_mutation(
    state: &Server,
    id: &str,
    method: &str,
    result: &mut Value,
) -> Result<(), Response> {
    let (field, full) = match method {
        "task.rename" => ("taskCatalog", true),
        "task.pin" => ("pinnedTasks", true),
        _ => ("tasks", false),
    };
    let filters = Filters {
        pinned: (method == "task.pin").then_some(true),
        limit: Some(5),
        ..Default::default()
    };
    result[field] = page(state, id, filters, full).await.map_err(failure)?;
    Ok(())
}

async fn page(
    state: &Server,
    id: &str,
    filters: Filters,
    full: bool,
) -> Result<Value, CatalogError> {
    let input = ListTasksInput {
        project_id: id.to_owned(),
        archived: filters.archived,
        completed: filters.completed,
        pinned: filters.pinned,
        search_term: filters.search_term,
        limit: filters.limit,
        cursor: filters.cursor,
        providers: filters
            .engines
            .map(|engines| engines.split(',').map(str::to_owned).collect()),
    };
    let mut page = if full {
        json!({"data":state.catalog.task_catalog(input).await?})
    } else {
        json!(state.catalog.task_page(input).await?)
    };
    visibility::tasks(state, &mut page).await;
    Ok(page)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryQuery {
    project_id: Option<String>,
    path: Option<PathBuf>,
    include_hidden: Option<bool>,
    kind: Option<String>,
}

pub async fn directories(
    State(state): State<App>,
    uri: axum::http::Uri,
    Query(query): Query<DirectoryQuery>,
) -> Result<Json<Value>, Response> {
    use codexly_service::filesystem;
    let files = uri.path() == "/v1/host-files";
    let roots = if files {
        attachments::host_roots(&state, query.project_id.as_deref().unwrap_or("temporary")).await?
    } else {
        state.config.workspace_roots.clone()
    };
    let requested = query
        .path
        .or_else(|| roots.first().cloned())
        .or_else(std::env::home_dir)
        .filter(|p| p.is_absolute())
        .ok_or_else(invalid)?;
    let path = tokio::fs::canonicalize(requested)
        .await
        .map_err(|_| invalid())?;
    if !allowed_in(&roots, &path).await {
        return Err(invalid());
    }
    let hidden = query.include_hidden.unwrap_or(false);
    let mut listing = if files {
        if state.config.remote_files() {
            codexly_service::workspace::check_user_target(
                &path,
                &state.config.application_directory,
                true,
            )
            .await
            .map_err(|_| invalid())?;
        }
        let kind = query.kind.as_deref().ok_or_else(invalid)?;
        json!(
            filesystem::list_host_files(&path, None, kind, hidden)
                .await
                .map_err(|_| invalid())?
        )
    } else {
        json!(
            filesystem::list_project_directories(&path, None, hidden)
                .await
                .map_err(|_| invalid())?
        )
    };
    // 桌面选择器可浏览所有磁盘，网络入口仅暴露显式授权根及其下级目录。
    if !roots.is_empty() {
        let mut visible = Vec::new();
        for root in roots {
            let root = tokio::fs::canonicalize(root).await.map_err(|_| invalid())?;
            if path == root {
                listing["parentPath"] = Value::Null
            }
            visible.push(json!({"name":root.file_name().unwrap_or(root.as_os_str()).to_string_lossy(),"path":root}));
        }
        listing["roots"] = json!(visible);
    }
    Ok(Json(listing))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectoryInput {
    parent_path: PathBuf,
    name: String,
}
pub async fn create_directory(
    State(state): State<App>,
    input: Result<Json<DirectoryInput>, JsonRejection>,
) -> Result<Json<Value>, Response> {
    let Json(input) = input.map_err(|_| invalid())?;
    if !input.parent_path.is_absolute() {
        return Err(invalid());
    }
    let parent = tokio::fs::canonicalize(input.parent_path)
        .await
        .map_err(|_| invalid())?;
    if !allowed(&state, &parent).await {
        return Err(invalid());
    }
    let created = codexly_service::project_directory_create::create_project_directory(
        parent.to_str().ok_or_else(invalid)?,
        &input.name,
    )
    .await
    .map_err(|_| invalid())?;
    Ok(Json(json!(created)))
}

pub async fn rename(State(state): State<App>, Path(id): Path<String>, input: Input) -> Response {
    let Ok(Json(input)) = input else {
        return invalid();
    };
    let Some(name) = input["name"].as_str() else {
        return invalid();
    };
    let row = match project_for_update(&state, &id, &input).await {
        Ok(row) => row,
        Err(response) => return response,
    };
    let project = match state.catalog.rename_project(&row, name).await {
        Ok(project) => project,
        Err(CatalogError::ProjectNotFound) => return missing(),
        Err(e) => return failure(e),
    };
    match visibility::projects(&state).await {
        Ok(page) => Json(json!({"project":project,"projects":page})).into_response(),
        Err(e) => failure(e),
    }
}
pub async fn order(State(state): State<App>, input: Input) -> Response {
    let Ok(Json(mut input)) = input else {
        return invalid();
    };
    let result = match visibility::order(&state, input["projectIds"].take()).await {
        Ok(ids) => {
            state
                .catalog
                .call("project.reorder", json!({"ids":ids}))
                .await
        }
        Err(e) => Err(e),
    };
    match result {
        Ok(_) => projects(State(state)).await,
        Err(CatalogError::InvalidMessage) => error(
            StatusCode::CONFLICT,
            "INVALID_REQUEST",
            "Project order must contain every project exactly once",
        ),
        Err(e) => failure(e),
    }
}

pub async fn remove(State(state): State<App>, Path(id): Path<String>, body: Input) -> Response {
    let Ok(Json(input)) = body else {
        return invalid();
    };
    if id == "temporary"
        || input.as_object().is_none_or(|fields| {
            fields
                .keys()
                .any(|k| !matches!(k.as_str(), "permanent" | "expectedRootId" | "expectedName"))
        })
        || input
            .get("permanent")
            .is_some_and(|value| !value.is_boolean())
    {
        return invalid();
    }
    let permanent = input["permanent"] == true;
    let row = match project_for_update(&state, &id, &input).await {
        Ok(row) => row,
        Err(response) => return response,
    };
    match state
        .catalog
        .call(
            "project.remove",
            json!({"id":id,"permanent":permanent,"current":row}),
        )
        .await
    {
        Ok(Value::Bool(true)) => {
            host::release_project(&state, &id).await;
            state.streams.forget(&id).await;
            let _ = state
                .native_events
                .send(json!({"removedProject":id,"permanent":permanent}));
            state.activity_changed();
            match visibility::projects(&state).await {
                Ok(page) => {
                    Json(json!({"projectId":id,"projects":page,"status":"removed"})).into_response()
                }
                Err(e) => failure(e),
            }
        }
        Ok(_) => error(
            StatusCode::NOT_FOUND,
            "PROJECT_NOT_FOUND",
            "Project not found",
        ),
        Err(CatalogError::TaskRunning) => {
            error(StatusCode::CONFLICT, "TASK_RUNNING", "Task is running")
        }
        Err(e) => failure(e),
    }
}

pub async fn acknowledge(State(state): State<App>, body: Input) -> Response {
    let Ok(Json(input)) = body else {
        return invalid();
    };
    let (Some(project), Some(task), Some(version)) = (
        input["projectId"].as_str(),
        input["taskId"].as_str(),
        input["version"].as_u64(),
    ) else {
        return invalid();
    };
    if project.is_empty() || task.is_empty() || version == 0 {
        return invalid();
    }
    if let Err(error) = visibility::task(&state, project, task).await {
        return error;
    }
    let acknowledged = state.streams.acknowledge(project, task, version).await;
    if acknowledged {
        state.activity_changed();
    }
    Json(json!({"acknowledged":acknowledged})).into_response()
}

pub async fn allowed(state: &Server, path: &std::path::Path) -> bool {
    allowed_in(&state.config.workspace_roots, path).await
}

pub async fn completed(State(state): State<App>, input: Input) -> Result<Json<Value>, Response> {
    let bad = || {
        error(
            StatusCode::BAD_REQUEST,
            "INVALID_QUERY",
            "Invalid completed task scopes or cursor",
        )
    };
    let Json(input) = input.map_err(|_| bad())?;
    if !state.config.workspace_roots.is_empty() {
        for project in input["projectIds"]
            .as_array()
            .filter(|ids| ids.len() <= 100)
            .ok_or_else(bad)?
        {
            visibility::project(&state, project.as_str().ok_or_else(bad)?).await?;
        }
    }
    let mut page = state
        .catalog
        .completed_tasks(&input)
        .await
        .map_err(|e| match e {
            CatalogError::InvalidMessage => bad(),
            _ => failure(e),
        })?;
    visibility::tasks(&state, &mut page).await;
    Ok(Json(page))
}

#[cfg(test)]
#[tokio::test]
async fn missing_worktree_checks_real_parent_against_roots() {
    #[cfg(target_os = "macos")]
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    #[cfg(not(target_os = "macos"))]
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("allowed");
    std::fs::create_dir(&root).unwrap();
    let roots = std::slice::from_ref(&root);
    assert!(!allowed_missing_worktree(roots, &root).await);
    assert!(allowed_missing_worktree(roots, &root.join("gone/tree")).await);
    assert!(!allowed_missing_worktree(roots, &dir.path().join("outside")).await);
    assert!(!allowed_missing_worktree(roots, &root.join("gone/../../outside")).await);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("absent"), root.join("broken")).unwrap();
        assert!(!allowed_missing_worktree(roots, &root.join("broken/gone")).await);
        std::os::unix::fs::symlink(dir.path(), root.join("link")).unwrap();
        assert!(!allowed_missing_worktree(roots, &root.join("link/gone")).await);
    }
}
