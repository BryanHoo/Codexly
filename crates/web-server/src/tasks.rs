use super::*;
use axum::{
    extract::Path,
    http::{HeaderMap, Method, Uri},
};
use codexly_service::{
    acp_task_creation, acp_task_management,
    acp_workspace::{Access, Error},
    project_root::RootError,
};
use std::collections::HashMap;
type Params = HashMap<String, String>;
type Reply = Result<Response, Response>;

pub fn access(state: &Server) -> Access<'_> {
    // 有显式工作区授权时以其为限，其余客户端一律使用按任务隔离的受管目录。
    if state.config.workspace_roots.is_empty() {
        return Access::Managed(&state.config.application_directory);
    }
    configured(state)
}

fn configured(state: &Server) -> Access<'_> {
    Access::Configured {
        default: &state.temporary_cwd,
        alias: &state.config.standalone_cwd,
        roots: &state.config.workspace_roots,
    }
}

fn existing_access<'a>(state: &'a Server, row: &Value) -> Access<'a> {
    // 旧临时任务可能在启动目录创建且没有初始化日志，只认可当前授权目录的精确路径。
    if row["projectId"].is_null()
        && state.config.workspace_roots.is_empty()
        && row["cwd"]
            .as_str()
            .map(std::path::Path::new)
            .is_some_and(|cwd| cwd == state.temporary_cwd || cwd == state.config.standalone_cwd)
    {
        Access::Configured {
            default: &state.temporary_cwd,
            alias: &state.config.standalone_cwd,
            roots: std::slice::from_ref(&state.temporary_cwd),
        }
    } else {
        access(state)
    }
}

pub fn failure(err: Error) -> Response {
    match err {
        Error::Temporary => invalid(),
        Error::Conflict => submissions::conflict(),
        Error::Unavailable => error(
            StatusCode::CONFLICT,
            "PROJECT_ROOT_INVALID",
            "Invalid project root",
        ),
        Error::Outside => workspace::outside_workspace(),
        Error::Project(RootError::Missing) => missing(),
        Error::Project(err) => workspace::root_failure(err),
    }
}

async fn owned(state: &Server, id: &str, task: &str) -> Result<Value, Response> {
    state
        .catalog
        .owned_task(id, task)
        .await
        .map_err(|_| error(StatusCode::NOT_FOUND, "TASK_NOT_FOUND", "Task not found"))
}

pub async fn scope(state: &Server, id: &str, task: &str) -> Result<Value, Response> {
    Ok(owned_workspace(state, id, task).await?.0)
}

pub async fn catalog_scope(
    state: &Server,
    id: &str,
    task: &str,
) -> Result<(Value, bool), Response> {
    let record = owned(state, id, task).await?;
    existing_access(state, &record)
        .catalog_scope(&state.catalog, &record)
        .await
        .map_err(failure)
}

pub async fn owned_workspace(
    state: &Server,
    id: &str,
    task: &str,
) -> Result<(Value, String), Response> {
    let record = owned(state, id, task).await?;
    resolve_task(state, &record).await
}

pub async fn resolve_task(state: &Server, record: &Value) -> Result<(Value, String), Response> {
    existing_access(state, record)
        .task(&state.catalog, record)
        .await
        .map_err(failure)
}

pub async fn workspace_scope(
    state: &Server,
    id: &str,
    path: Option<&str>,
) -> Result<Value, Response> {
    access(state)
        .preview_scope(&state.catalog, id, path)
        .await
        .map_err(failure)
}

pub async fn creation_id(state: &Server, project: &str, key: &str) -> Result<String, Response> {
    // 升级前可能已经建好任务但尚未收到首发响应，不能为同一个键再分配目录。
    let previous = acp_task_creation::legacy_id(project, key);
    let found = state
        .catalog
        .call("task.read", json!({"id":previous,"forCreation":true}))
        .await
        .map_err(catalog::failure)?;
    if found["creationConflict"] == true {
        return Err(submissions::conflict());
    }
    Ok(if found.is_null() {
        submissions::task_id(project, key)
    } else {
        previous
    })
}

pub async fn create(
    state: &Server,
    project: &str,
    engine: &str,
    task: &str,
    path: Option<&str>,
) -> Result<Value, Response> {
    // 已存在的临时任务以原工作区为准。先按当前入口权限核验目录或会话绑定，
    // 再返回旧任务。不能按重试端的默认目录另建索引，也不能把外部目录标为可清理。
    if project == "temporary" {
        let row = state
            .catalog
            .call("task.read", json!({"id":task}))
            .await
            .map_err(catalog::failure)?;
        if !row.is_null() {
            if !row["projectId"].is_null()
                || row["provider"] != engine
                || path.is_some_and(|p| p != row["cwd"])
            {
                return Err(submissions::conflict());
            }
            resolve_task(state, &row).await?;
            return Ok(row);
        }
    }
    acp_task_creation::create(&access(state), &state.catalog, project, engine, task, path)
        .await
        .map_err(failure)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    engine: Option<String>,
    root_path: Option<String>,
    worktree_path: Option<String>,
}

pub async fn start(
    State(state): State<App>,
    Path(path): Path<Params>,
    headers: HeaderMap,
    body: Input,
) -> Reply {
    let Json(body) = body.map_err(|_| invalid())?;
    let input: Start = serde_json::from_value(body).map_err(|_| invalid())?;
    let id = catalog::scope(&path).ok_or_else(missing)?;
    if let Some(root) = input.root_path {
        if input.worktree_path.is_none()
            || submissions::project(&state, id).await?["rootPath"] != root
        {
            return Err(invalid());
        }
    } else if input.worktree_path.is_some() {
        return Err(invalid());
    }
    let key = submissions::key(&headers)?;
    // 空任务和首发使用同一创建键。不同权限入口同时到达时，只允许胜出者选择初始目录。
    let _creation = mutations::lock_submission(&state, id, key).await;
    let engine = match input.engine {
        Some(engine) => engine,
        None => state
            .catalog
            .preferences()
            .await
            .map_err(catalog::failure)?["defaultAgent"]
            .as_str()
            .unwrap_or("codex")
            .to_owned(),
    };
    if !codexly_service::valid_agent_engine(&engine) {
        return Err(invalid());
    }
    let task = creation_id(&state, id, key).await?;
    let row = create(&state, id, &engine, &task, input.worktree_path.as_deref()).await?;
    let mut task =
        codexly_service::local_catalog::sidebar::map_task(&row).map_err(catalog::failure)?;
    task.engine = Some(engine);
    Ok((StatusCode::CREATED, Json(json!({"task":task}))).into_response())
}

async fn delete(state: &Server, id: &str, task: &str, params: Value) -> Result<Value, Response> {
    let row = owned(state, id, task).await?;
    let (scope, _) = existing_access(state, &row)
        .catalog_scope(&state.catalog, &row)
        .await
        .map_err(failure)?;
    let result = host::call(state, "task.delete", params, scope).await?;
    if id == "temporary"
        && let Some(cwd) = row["cwd"].as_str()
    {
        acp_task_creation::release(&state.config.application_directory, &state.catalog, cwd)
            .await
            .map_err(failure)?;
    }
    Ok(result)
}

pub async fn manage(
    State(state): State<App>,
    Path(path): Path<Params>,
    uri: Uri,
    method: Method,
    headers: HeaderMap,
    body: Input,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    let Json(mut params) = body.map_err(|_| invalid())?;
    if !params.is_object()
        || params.get("taskId").is_some()
        || params.get("archivedFilter").is_some()
        || params.get("idempotencyKey").is_some()
    {
        return Err(invalid());
    }
    let op = if method == Method::DELETE {
        "task.delete"
    } else {
        match uri.path().rsplit('/').next() {
            Some("rename") => "task.rename",
            Some("pin") => "task.pin",
            Some("archive") => "task.archive",
            Some("unarchive") => "task.unarchive",
            Some("fork") => {
                let key = headers
                    .get("idempotency-key")
                    .and_then(|value| value.to_str().ok())
                    .ok_or_else(invalid)?;
                params["idempotencyKey"] = json!(key);
                "task.fork"
            }
            _ => return Err(missing()),
        }
    };
    params["taskId"] = json!(task);
    acp_task_management::validate(op, &params).map_err(|_| invalid())?;
    if let Some(title) = params["title"].as_str() {
        params["title"] = json!(title.trim())
    }
    if op == "task.delete" {
        delete(&state, id, task, params).await?;
    } else if op == "task.fork" {
        let scope = scope(&state, id, task).await?;
        let result = host::call(&state, op, params, scope).await?;
        return Ok((StatusCode::CREATED, Json(result)).into_response());
    } else {
        let scope = catalog_scope(&state, id, task).await?.0;
        host::call(&state, op, params, scope).await?;
    }
    let mut result = acp_task_management::response(&state.catalog, id, task, op)
        .await
        .map_err(|_| missing())?
        .ok_or_else(invalid)?;
    // 所有客户端直接采用后台排序的首屏或目录，避免写入后再请求一次列表。
    catalog::after_mutation(&state, id, op, &mut result).await?;
    Ok(Json(result).into_response())
}

pub async fn turn(
    State(state): State<App>,
    Path(path): Path<Params>,
    uri: Uri,
    headers: HeaderMap,
    body: Input,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    let turn = &path["turn"];
    let Json(input) = body.map_err(|_| invalid())?;
    let steer = uri.path().ends_with("/steer");
    if input["taskId"] != *task {
        return Err(error(
            StatusCode::NOT_FOUND,
            "TASK_NOT_FOUND",
            "Task not found",
        ));
    }
    if input
        .as_object()
        .is_none_or(|fields| fields.len() != if steer { 2 } else { 1 })
    {
        return Err(invalid());
    }
    let scope = scope(&state, id, task).await?;
    let steering = if steer {
        let key = submissions::key(&headers)?;
        let delivery = mutations::lock_submission(&state, id, key).await;
        // 路径中的回合也是提交身份的一部分，避免同键误命中其他回合或普通发送。
        let identity = submissions::identity(id, task, key, &json!(["turn.steer", turn, input]));
        if let Some(result) = submissions::replay(&state, &identity).await? {
            return Ok((StatusCode::ACCEPTED, Json(result)).into_response());
        }
        Some((identity, delivery))
    } else {
        None
    };
    let snapshot = host::call(&state, "task.read", json!({"taskId":task}), scope.clone()).await?;
    let current = snapshot["snapshot"]["turns"]
        .as_array()
        .and_then(|turns| turns.iter().find(|t| t["id"] == *turn))
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "TURN_NOT_FOUND", "Turn not found"))?;
    if let Some((identity, _delivery)) = steering {
        if current["status"] != "running" {
            return Err(error(
                StatusCode::CONFLICT,
                "TURN_NOT_RUNNING",
                "Turn is not running",
            ));
        }
        let prompt = attachments::prompt(&state, id, &input["input"]).await?;
        let mut params = json!({"taskId":task,"turnId":turn,"input":prompt});
        if snapshot["snapshot"]["acpSession"]["canSteer"] == true {
            params["idempotencyKey"] = identity["key"].clone();
        }
        let response = submissions::deliver(&state, "turn.steer", identity, params, scope).await?;
        attachments::consume(&state, id, &input["input"]["attachments"]).await;
        return Ok((StatusCode::ACCEPTED, Json(response)).into_response());
    }
    // 已完成的回合直接确认，禁止将中断意图转给后续回合。
    if current["status"] == "running" {
        host::call(
            &state,
            "turn.interrupt",
            json!({"taskId":task,"turnId":turn}),
            scope,
        )
        .await?;
    }
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"status":"interrupting","taskId":task,"turnId":turn})),
    )
        .into_response())
}

pub async fn delete_archived(
    State(state): State<App>,
    Path(path): Path<Params>,
    body: Input,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let Json(input) = body.map_err(|_| invalid())?;
    submissions::project(&state, id).await?;
    let state = state.as_ref();
    let (deleted, failed) = acp_task_management::delete_archived(
        &state.catalog,
        id,
        &input,
        |task, params| async move { delete(state, id, &task, params).await.is_ok() },
    )
    .await
    .map_err(catalog::failure)?;
    Ok(Json(json!({"deletedCount":deleted.len(),"failedCount":failed})).into_response())
}
