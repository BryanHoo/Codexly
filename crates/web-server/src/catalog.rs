use super::*;
use axum::http::HeaderMap;
use codexly_service::local_catalog::{CatalogError, application_preferences};
use sha2::{Digest, Sha256};

fn failure(e: CatalogError) -> Response {
    match e {
        CatalogError::InvalidMessage => invalid(),
        CatalogError::ProjectPathInUse | CatalogError::ProjectRootChanged => {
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
    if input["action"] == "remove"
        && input["id"]
            .as_str()
            .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > 200)
    {
        return invalid();
    }
    match state.catalog.call("prompts.sync", input).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => failure(e),
    }
}

pub fn web_ids(project: &mut codexly_service::sidebar::Project) {
    // Web 文件与 Git 路由使用路径摘要，桌面仍使用既有 IPC 标识。
    for root in &mut project.roots {
        root.id = root_id(&root.path);
    }
}
pub fn root_id(path: &str) -> String {
    codexly_service::encoding::encode_lower_hex(&Sha256::digest(path.as_bytes())[..16])
}
pub async fn projects(State(state): State<App>) -> Response {
    match state.catalog.project_page().await {
        Ok(mut page) => {
            page.data.iter_mut().for_each(web_ids);
            Json(page).into_response()
        }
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
        // 新目录和原项目都必须属于 Web 宿主允许访问的工作区。
        let Ok(row) = state.catalog.call("project.read", json!({"id":id})).await else {
            return invalid();
        };
        let Some(old) = row["path"].as_str() else {
            return missing();
        };
        if !state.config.workspace_roots.is_empty() {
            let old = std::path::Path::new(old);
            // 原目录仍在时校验真实路径，只有目录确实丢失时才回溯最近的现存父目录。
            let authorized = match tokio::fs::canonicalize(old).await {
                Ok(path) => allowed(&state, &path).await,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    allowed_missing_worktree(&state.config.workspace_roots, old).await
                }
                Err(_) => false,
            };
            if !authorized {
                return invalid();
            }
        }
        state.catalog.relink_project(&row, &path).await
    } else {
        state
            .catalog
            .add_project(vec![codexly_service::local_catalog::project_path(&path)])
            .await
    };
    let mut project = match result {
        Ok(p) => p,
        Err(e) => return failure(e),
    };
    if let Some(id) = relink {
        host::release_project(&state, &id).await;
    }
    web_ids(&mut project);
    match state.catalog.project_page().await {
        Ok(mut page) => {
            page.data.iter_mut().for_each(web_ids);
            Json(json!({"project":project,"projects":page})).into_response()
        }
        Err(e) => failure(e),
    }
}
pub async fn read(state: &Server) -> Result<Value, CatalogError> {
    let value = state
        .catalog
        .call("app.preferences.read", Value::Null)
        .await?;
    if value.is_null() {
        Ok(application_preferences::contract()?["defaults"].clone())
    } else {
        Ok(value)
    }
}
pub async fn preferences(State(state): State<App>) -> Response {
    match read(&state).await {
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
    let baseline = match read(&state).await {
        Ok(v) => v,
        Err(e) => return failure(e),
    };
    match state
        .catalog
        .call(
            "app.preferences.patch",
            json!({"changes":changes,"baseline":baseline}),
        )
        .await
    {
        Ok(value) => Json(value).into_response(),
        Err(e) => failure(e),
    }
}

use axum::extract::{Path, Query};
use std::collections::{HashMap, HashSet};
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
    if id != "temporary" {
        match state.catalog.call("project.read", json!({"id":id})).await {
            Ok(p) if p.is_null() => {
                return error(
                    StatusCode::NOT_FOUND,
                    "PROJECT_NOT_FOUND",
                    "Project not found",
                );
            }
            Err(e) => return failure(e),
            _ => {}
        }
    }
    let full = uri.path().ends_with("/catalog");
    if filters.limit.is_some_and(|v| !(1..=100).contains(&v))
        || filters
            .search_term
            .as_ref()
            .is_some_and(|s| s.is_empty() || s.encode_utf16().count() > 200)
    {
        return invalid();
    }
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

pub async fn archived(state: &Server, id: &str) -> Result<Value, Response> {
    page(
        state,
        id,
        Filters {
            archived: Some(true),
            ..Default::default()
        },
        true,
    )
    .await
    .map_err(failure)
}

async fn page(
    state: &Server,
    id: &str,
    filters: Filters,
    full: bool,
) -> Result<Value, CatalogError> {
    let mut query = json!({"projectId":(id!="temporary").then_some(id),"archived":filters.archived,"completed":filters.completed,"pinned":filters.pinned,"searchTerm":filters.search_term,"limit":if full{100}else{filters.limit.unwrap_or(50)},"cursor":filters.cursor});
    if let Some(engines) = filters.engines {
        query["providers"] = json!(engines.split(',').collect::<Vec<_>>());
    }
    let mut data = Vec::new();
    let mut seen = HashSet::new();
    // 搜索和置顶目录需要完整结果，跨页更新时保留先出现的较新记录。
    for _ in 0..1000 {
        let page = state.catalog.call("task.list", query.clone()).await?;
        let Some(rows) = page["data"].as_array() else {
            return Err(CatalogError::StateUnavailable);
        };
        for row in rows {
            let task = codexly_service::local_catalog::sidebar::map_task(row)?;
            if task.project_id != id {
                return Err(CatalogError::InvalidMessage);
            }
            if !full || seen.insert(task.id.clone()) {
                data.push(task)
            }
            if data.len() > 10000 {
                return Err(CatalogError::StateUnavailable);
            }
        }
        if !full {
            return Ok(json!({"data":data,"nextCursor":page["nextCursor"]}));
        }
        if page["nextCursor"].is_null() {
            return Ok(json!({"data":data}));
        }
        if query["cursor"] == page["nextCursor"] {
            break;
        }
        query["cursor"] = page["nextCursor"].clone();
    }
    Err(CatalogError::StateUnavailable)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryQuery {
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
    let roots = &state.config.workspace_roots;
    let requested = query
        .path
        .or_else(|| roots.first().cloned())
        .or_else(std::env::home_dir)
        .filter(|p| p.is_absolute())
        .ok_or_else(invalid)?;
    let path = tokio::fs::canonicalize(requested)
        .await
        .map_err(|_| invalid())?;
    if !allowed(&state, &path).await {
        return Err(invalid());
    }
    let hidden = query.include_hidden.unwrap_or(false);
    let mut listing = if uri.path() == "/v1/host-files" {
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
    let Some(name) = input["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 256)
    else {
        return invalid();
    };
    let value = match state
        .catalog
        .call("project.rename", json!({"id":id,"name":name}))
        .await
    {
        Ok(v) if v.is_null() => return missing(),
        Ok(v) => v,
        Err(e) => return failure(e),
    };
    let Ok(mut project) = codexly_service::local_catalog::sidebar::map_project(&value) else {
        return invalid();
    };
    web_ids(&mut project);
    match state.catalog.project_page().await {
        Ok(mut page) => {
            page.data.iter_mut().for_each(web_ids);
            Json(json!({"project":project,"projects":page})).into_response()
        }
        Err(e) => failure(e),
    }
}
pub async fn order(State(state): State<App>, input: Input) -> Response {
    let Ok(Json(input)) = input else {
        return invalid();
    };
    match state
        .catalog
        .call("project.reorder", json!({"ids":input["projectIds"]}))
        .await
    {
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
    let permanent = input["permanent"].as_bool().unwrap_or(false);
    if id == "temporary" || (input != json!({}) && input != json!({"permanent":permanent})) {
        return invalid();
    }
    match state
        .catalog
        .call("project.remove", json!({"id":id,"permanent":permanent}))
        .await
    {
        Ok(Value::Bool(true)) => {
            host::release_project(&state, &id).await;
            state.streams.forget(&id).await;
            let _ = state.events.send(json!({"type":"task-activity.changed"}));
            match state.catalog.project_page().await {
                Ok(mut page) => {
                    page.data.iter_mut().for_each(web_ids);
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
    let acknowledged = state.streams.acknowledge(project, task, version).await;
    if acknowledged {
        let _ = state.events.send(json!({"type":"task-activity.changed"}));
    }
    Json(json!({"acknowledged":acknowledged})).into_response()
}

pub async fn allowed(state: &Server, path: &std::path::Path) -> bool {
    allowed_in(&state.config.workspace_roots, path).await
}

pub async fn allowed_missing_worktree(roots: &[PathBuf], path: &std::path::Path) -> bool {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return false;
    }
    // 仅缺失的目录可以向上回溯。失效链接也有元数据，不能跳过它去授权上层目录。
    for ancestor in path.ancestors() {
        match tokio::fs::symlink_metadata(ancestor).await {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(_) if ancestor != path => {
                // 先解析最近的现存目录，让盘符前缀、目录别名与白名单使用同一种表示。
                let Ok(parent) = tokio::fs::canonicalize(ancestor).await else {
                    return false;
                };
                return tokio::fs::metadata(&parent).await.is_ok_and(|m| m.is_dir())
                    && allowed_in(roots, &parent).await;
            }
            _ => return false,
        }
    }
    false
}

async fn allowed_in(roots: &[PathBuf], path: &std::path::Path) -> bool {
    if roots.is_empty() {
        return true;
    }
    for root in roots {
        if tokio::fs::canonicalize(root)
            .await
            .is_ok_and(|root| path.starts_with(root))
        {
            return true;
        }
    }
    false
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
    let ids = input["projectIds"]
        .as_array()
        .filter(|v| v.len() <= 100)
        .ok_or_else(bad)?;
    let cursor = match input.get("cursor") {
        Some(value) => Some(value.as_object().ok_or_else(bad)?),
        None => None,
    };
    if cursor.is_some_and(|c| c.len() != ids.len())
        || input
            .as_object()
            .is_none_or(|v| v.len() != 1 + usize::from(cursor.is_some()))
    {
        return Err(bad());
    }
    let mut active = Vec::new();
    let mut next = serde_json::Map::new();
    for id in ids {
        let id = id
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
            .ok_or_else(bad)?;
        if next.insert(id.to_owned(), Value::Null).is_some() {
            return Err(bad());
        }
        let after = if let Some(cursor) = cursor {
            let value = cursor.get(id).ok_or_else(bad)?;
            if value.is_null() {
                continue;
            }
            Some(
                value
                    .as_str()
                    .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 4096)
                    .ok_or_else(bad)?
                    .to_owned(),
            )
        } else {
            None
        };
        active.push((id, after));
    }
    // SQLite 目录共用同一个连接，依次读取各项目，避免同时占用多个阻塞线程等同一把锁。
    let limit = 10u32.div_ceil(active.len().max(1) as u32);
    let mut tasks = Vec::new();
    for (id, cursor) in active {
        if id != "temporary"
            && state
                .catalog
                .call("project.read", json!({"id":id}))
                .await
                .map_err(failure)?
                .is_null()
        {
            return Err(error(
                StatusCode::NOT_FOUND,
                "PROJECT_NOT_FOUND",
                "Project not found",
            ));
        }
        let mut result = page(
            &state,
            id,
            Filters {
                completed: Some(true),
                limit: Some(limit),
                cursor,
                ..Default::default()
            },
            false,
        )
        .await
        .map_err(|err| {
            if matches!(err, CatalogError::InvalidMessage) {
                bad()
            } else {
                failure(err)
            }
        })?;
        next[id] = result["nextCursor"].take();
        tasks.append(result["data"].as_array_mut().ok_or_else(bad)?);
    }
    tasks.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
    Ok(Json(
        json!({"data":tasks,"nextCursor":next.values().any(|v|!v.is_null()).then_some(&next)}),
    ))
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
