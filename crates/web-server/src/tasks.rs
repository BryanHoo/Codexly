use super::*;
use axum::{
    extract::Path,
    http::{HeaderMap, Method, Uri},
};
use codexly_service::acp_task_management;
use std::collections::HashMap;
type Params = HashMap<String, String>;
type Reply = Result<Response, Response>;

// 任务记录只用于校验归属，不能用记录中的任意 cwd 扩大宿主可访问的目录。
pub async fn scope(state: &Server, id: &str, task: &str) -> Result<Value, Response> {
    let (scope, _) = owned_workspace(state, id, task).await?;
    Ok(scope)
}

// 只在项目工作树确实消失时允许管理记录、读取本地历史。存在但未授权的目录、
// 旧临时目录和 I/O 错误仍沿用原校验，执行、分支和队列始终走严格的 scope。
pub async fn catalog_scope(
    state: &Server,
    id: &str,
    task: &str,
) -> Result<(Value, bool), Response> {
    match scope(state, id, task).await {
        Ok(scope) => Ok((scope, false)),
        Err(err) if id != "temporary" && err.status() == StatusCode::BAD_REQUEST => {
            let record = state
                .catalog
                .owned_task(id, task)
                .await
                .map_err(|_| missing())?;
            let path = std::path::Path::new(record["cwd"].as_str().ok_or_else(invalid)?);
            if catalog::allowed_missing_worktree(&state.config.workspace_roots, path).await {
                return Ok((submissions::project(state, id).await?, true));
            }
            Err(err)
        }
        Err(err) => Err(err),
    }
}

pub async fn owned_workspace(
    state: &Server,
    id: &str,
    task: &str,
) -> Result<(Value, String), Response> {
    let record = state
        .catalog
        .owned_task(id, task)
        .await
        .map_err(|_| error(StatusCode::NOT_FOUND, "TASK_NOT_FOUND", "Task not found"))?;
    let cwd = record["cwd"].as_str().ok_or_else(invalid)?;
    if id == "temporary" && std::path::Path::new(cwd) != state.temporary_cwd {
        // 仅已核实归属的历史任务可沿用旧目录。按真实路径检查本次启动的目录限制，
        // 保留原始 cwd 与会话绑定一致，不能把旧目录作为新任务的默认目录。
        if !std::path::Path::new(cwd).is_absolute() {
            return Err(invalid());
        }
        let root = codexly_service::workspace::canonical_root(cwd)
            .await
            .map_err(|_| invalid())?;
        if !catalog::allowed(state, &root).await {
            return Err(invalid());
        }
        // 将本次已授权的旧目录交给宿主复核。新任务仍走 task_workspace 的默认目录限制。
        let root = codexly_service::local_catalog::project_path(&root);
        return Ok((
            json!({"kind":"temporary","id":id,"rootPath":root,"runtimeWorkspaceRoots":[root]}),
            cwd.to_owned(),
        ));
    }
    task_workspace(state, id, Some(cwd)).await
}

pub async fn workspace_scope(
    state: &Server,
    id: &str,
    path: Option<&str>,
) -> Result<Value, Response> {
    let (mut scope, cwd) = task_workspace(state, id, path).await?;
    scope["rootPath"] = json!(cwd);
    scope["runtimeWorkspaceRoots"] = json!([cwd]);
    Ok(scope)
}

// 同一项目的所有任务共享一个宿主路由。工作树只决定任务 cwd，不能改变路由的项目根。
pub async fn task_workspace(
    state: &Server,
    id: &str,
    path: Option<&str>,
) -> Result<(Value, String), Response> {
    let scope = submissions::project(state, id).await?;
    if id != "temporary"
        && !tokio::fs::metadata(scope["rootPath"].as_str().ok_or_else(invalid)?)
            .await
            .is_ok_and(|m| m.is_dir())
    {
        return Err(error(
            StatusCode::CONFLICT,
            "PROJECT_ROOT_INVALID",
            "Invalid project root",
        ));
    }
    if let Some(path) = path
        && scope["rootPath"] != path
        // 仅兼容启动时配置的别名，不接受客户端指定的其他临时目录。
        && !(id == "temporary" && std::path::Path::new(path) == state.config.standalone_cwd)
    {
        if id == "temporary" {
            return Err(invalid());
        }
        let resolved = workspace::authorized_root(state, id, path).await?;
        // 与 Git 工作树和桌面任务保持同一规范路径，避免 Windows 前缀差异导致后续提交被拒绝。
        return Ok((
            scope,
            codexly_service::local_catalog::project_path(&resolved),
        ));
    }
    let cwd = scope["rootPath"].as_str().ok_or_else(invalid)?.to_owned();
    Ok((scope, cwd))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    engine: Option<String>,
    root_path: Option<String>,
    worktree_path: Option<String>,
}

pub async fn start(State(state): State<App>, Path(path): Path<Params>, body: Input) -> Reply {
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
    let (scope, cwd) = task_workspace(&state, id, input.worktree_path.as_deref()).await?;
    let engine = match input.engine {
        Some(engine) => engine,
        None => catalog::read(&state).await.map_err(|_| missing())?["defaultAgent"]
            .as_str()
            .unwrap_or("codex")
            .to_owned(),
    };
    if !codexly_service::valid_agent_engine(&engine) {
        return Err(invalid());
    }
    let mut params = json!({"engine":engine});
    if input.worktree_path.is_some() {
        params["workspacePath"] = json!(cwd);
    }
    let task = host::call(&state, "task.start", params, scope).await?;
    Ok((StatusCode::CREATED, Json(json!({"task":task}))).into_response())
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
    let scope = if op == "task.fork" {
        scope(&state, id, task).await?
    } else {
        catalog_scope(&state, id, task).await?.0
    };
    let result = host::call(&state, op, params, scope).await?;
    if op == "task.fork" {
        return Ok((StatusCode::CREATED, Json(result)).into_response());
    }
    let mut result = acp_task_management::response(&state.catalog, id, task, op)
        .await
        .map_err(|_| missing())?
        .ok_or_else(invalid)?;
    // 旧 Web 客户端用写入后的列表更新侧栏，桌面 IPC 只需要变更的条目。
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
        let key = headers
            .get("idempotency-key")
            .and_then(|k| k.to_str().ok())
            .filter(|k| !k.trim().is_empty() && k.len() <= 128)
            .ok_or_else(invalid)?;
        // 路径中的回合也是提交身份的一部分，避免同键误命中其他回合或普通发送。
        let identity = submissions::identity(id, task, key, &json!(["turn.steer", turn, input]));
        if let Some(result) = submissions::replay(&state, &identity).await? {
            return Ok((StatusCode::ACCEPTED, Json(result)).into_response());
        }
        Some(identity)
    } else {
        None
    };
    let snapshot = host::call(&state, "task.read", json!({"taskId":task}), scope.clone()).await?;
    let current = snapshot["snapshot"]["turns"]
        .as_array()
        .and_then(|turns| turns.iter().find(|t| t["id"] == *turn))
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "TURN_NOT_FOUND", "Turn not found"))?;
    if let Some(identity) = steering {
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
    let filter = acp_task_management::ArchiveFilter::parse(&input).map_err(|_| invalid())?;
    submissions::project(&state, id).await?;
    // 分页完成后才开始删除，防止跳页。逐项复核状态，已恢复、越界和失败的条目只计入失败数。
    let page = catalog::archived(&state, id).await?;
    let tasks = page["data"].as_array().ok_or_else(invalid)?;
    let mut deleted = 0;
    let mut failed = 0;
    for task in tasks {
        if !task["updatedAt"]
            .as_str()
            .is_some_and(|t| filter.matches(t))
        {
            continue;
        }
        let task = task["id"].as_str().ok_or_else(invalid)?;
        let result = async {
            let (scope, _) = catalog_scope(&state, id, task).await.ok()?;
            let record = state.catalog.owned_task(id, task).await.ok()?;
            let metadata = codexly_service::local_catalog::sidebar::map_task(&record).ok()?;
            if record["archived"] != true || !filter.matches(&metadata.updated_at) {
                return None;
            }
            host::call(&state, "task.delete", json!({"taskId":task}), scope)
                .await
                .ok()
        }
        .await;
        if result.is_some() {
            deleted += 1;
        } else {
            failed += 1;
        }
    }
    Ok(Json(json!({"deletedCount":deleted,"failedCount":failed})).into_response())
}
