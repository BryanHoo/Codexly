//! 目录、历史和事件共享一个后台。只在配置了工作区范围的入口过滤，权限不按设备类型决定。
use super::*;
use axum::{
    RequestExt,
    extract::{MatchedPath, Path},
};
use codexly_service::{
    acp_workspace::allowed_missing_worktree, local_catalog::CatalogError, sidebar::ProjectPage,
};
use futures_util::{StreamExt, stream};
use std::collections::{HashMap, HashSet};

pub async fn root(state: &Server, path: &str) -> bool {
    if state.config.workspace_roots.is_empty() {
        return true;
    }
    let path = std::path::Path::new(path);
    // 离线盘或权限错误不能当作目录丢失。只有确实缺失时才回溯最近的现存父目录。
    let check = async {
        match tokio::fs::canonicalize(path).await {
            Ok(root) => catalog::allowed(state, &root).await,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                allowed_missing_worktree(&state.config.workspace_roots, path).await
            }
            _ => false,
        }
    };
    tokio::time::timeout(std::time::Duration::from_millis(500), check)
        .await
        .unwrap_or(false)
}

pub async fn project(state: &Server, id: &str) -> Result<(), Response> {
    if state.config.workspace_roots.is_empty() || id == "temporary" {
        return Ok(());
    }
    let row = state
        .catalog
        .call("project.read", json!({"id":id}))
        .await
        .map_err(catalog::failure)?;
    if root(state, row["path"].as_str().ok_or_else(missing)?).await {
        Ok(())
    } else {
        Err(workspace::outside_workspace())
    }
}

pub async fn record(state: &Server, row: &Value) -> bool {
    if state.config.workspace_roots.is_empty() {
        return true;
    }
    let Some(cwd) = row["cwd"].as_str() else {
        return false;
    };
    let id = row["projectId"].as_str().unwrap_or("temporary");
    root(state, cwd).await && project(state, id).await.is_ok()
}

pub async fn task(state: &Server, project_id: &str, task_id: &str) -> Result<(), Response> {
    if state.config.workspace_roots.is_empty() {
        return Ok(());
    }
    project(state, project_id).await?;
    let row = state
        .catalog
        .owned_task(project_id, task_id)
        .await
        .map_err(|_| missing())?;
    if root(state, row["cwd"].as_str().ok_or_else(missing)?).await {
        Ok(())
    } else {
        Err(workspace::outside_workspace())
    }
}

pub async fn authorize(state: &App, req: &mut Request) -> Result<(), Response> {
    let Some(path) = req.extensions().get::<MatchedPath>() else {
        return Ok(());
    };
    let route = path.as_str();
    if route.starts_with("/v1/acp/plans/{plan}") {
        let Path(id) = req
            .extract_parts::<Path<String>>()
            .await
            .map_err(|_| invalid())?;
        let plan = plans::Plan::resolve(state, id).await?;
        req.extensions_mut().insert(plan);
        return Ok(());
    }
    if state.config.workspace_roots.is_empty()
        || !(route.starts_with("/v1/projects/{id}/")
            || route.starts_with("/v1/temporary/tasks/{task}"))
    {
        return Ok(());
    }
    // 导航针对已移除或不属于该项目的旧链接返回空快照。实际读取仍由 read_navigable
    // 在快照前后核对归属，并在访问宿主前由 catalog_scope 校验工作区。
    let navigation = route.ends_with("/navigation");
    let Path(params) = req
        .extract_parts::<Path<HashMap<String, String>>>()
        .await
        .map_err(|_| invalid())?;
    let id = catalog::scope(&params).ok_or_else(missing)?;
    if let Some(task_id) = params.get("task").filter(|_| !navigation) {
        task(state, id, task_id).await
    } else {
        project(state, id).await
    }
}

pub async fn projects(state: &Server) -> Result<ProjectPage, CatalogError> {
    let mut page = state.catalog.project_page().await?;
    if !state.config.workspace_roots.is_empty() {
        page.data = stream::iter(page.data)
            .map(|project| async move {
                let first = project.roots.first()?;
                root(state, &first.path).await.then_some(project)
            })
            .buffered(8)
            .filter_map(std::future::ready)
            .collect()
            .await;
    }
    Ok(page)
}

// 受限入口的排序只替换可见项目的位置。未知项目、重复 ID 和缺项交给目录事务拒绝。
pub async fn order(state: &Server, requested: Value) -> Result<Value, CatalogError> {
    if state.config.workspace_roots.is_empty() {
        return Ok(requested);
    }
    let ids = requested.as_array().ok_or(CatalogError::InvalidMessage)?;
    let mut all = state.catalog.call("project.list", Value::Null).await?;
    let list = all.as_array_mut().ok_or(CatalogError::InvalidMessage)?;
    let mut next = ids.iter();
    for entry in list {
        *entry = if root(
            state,
            entry["path"].as_str().ok_or(CatalogError::InvalidMessage)?,
        )
        .await
        {
            next.next().ok_or(CatalogError::InvalidMessage)?.clone()
        } else {
            entry["id"].take()
        };
    }
    if next.next().is_some() {
        return Err(CatalogError::InvalidMessage);
    }
    Ok(all)
}

pub async fn tasks(state: &Server, page: &mut Value) {
    if state.config.workspace_roots.is_empty() {
        return;
    }
    let Some(rows) = page["data"].as_array_mut() else {
        return;
    };
    // 同一个目录可能有上万条记录，每次读取只解析一次真实路径，避免逐任务访问文件系统。
    let paths: HashSet<_> = rows
        .iter()
        .filter_map(|r| r["workspacePath"].as_str())
        .collect();
    let paths: Vec<_> = paths.into_iter().map(str::to_owned).collect();
    let visible: HashSet<_> = stream::iter(paths)
        .map(|path| async move { root(state, &path).await.then_some(path) })
        .buffer_unordered(8)
        .filter_map(std::future::ready)
        .collect()
        .await;
    rows.retain(|r| {
        r["workspacePath"]
            .as_str()
            .is_some_and(|path| visible.contains(path))
    });
}

// 订阅建立后仍可能发生重连项目和任务移除。每次仅核实本次变更涉及的资源。
pub async fn change(state: &Server, event: &mut Value) -> bool {
    if state.config.workspace_roots.is_empty() {
        return true;
    }
    if let Some(id) = event["projectId"].as_str() {
        return match event["taskId"].as_str() {
            Some(item) => task(state, id, item).await.is_ok(),
            None => project(state, id).await.is_ok(),
        };
    }
    if event["type"] == "catalog.changed" {
        for name in ["tasks", "queues"] {
            let Some(items) = event[name].as_array_mut() else {
                return false;
            };
            let mut visible = Vec::new();
            for item in items.drain(..) {
                let allowed = if name == "tasks" {
                    if let Some(id) = item.as_str() {
                        project(state, id).await.is_ok()
                    } else {
                        false
                    }
                } else if let (Some(id), Some(key)) = (item[0].as_str(), item[1].as_str()) {
                    task(state, id, key).await.is_ok()
                } else {
                    false
                };
                if allowed {
                    visible.push(item)
                }
            }
            *items = visible;
        }
    }
    true
}

pub async fn metrics(State(state): State<App>) -> Result<Json<Value>, Response> {
    let mut page = state.streams.metrics().await;
    if !state.config.workspace_roots.is_empty()
        && let Some(rows) = page["projects"].as_array_mut()
        && !rows.is_empty()
    {
        // 先释放事件流锁，再复用目录授权。临时任务跨多个根汇总，无法安全拆分到受限入口。
        let visible: HashSet<_> = projects(&state)
            .await
            .map_err(catalog::failure)?
            .data
            .into_iter()
            .map(|project| project.id)
            .collect();
        rows.retain(|row| {
            row["projectId"]
                .as_str()
                .is_some_and(|id| id != "temporary" && visible.contains(id))
        });
    }
    Ok(Json(page))
}

pub async fn activities(State(state): State<App>) -> Json<Value> {
    let mut page = state.streams.activities().await;
    if !state.config.workspace_roots.is_empty()
        && let Some(items) = page["data"].as_array_mut()
    {
        let mut visible = Vec::new();
        for item in items.drain(..) {
            if let (Some(project), Some(id)) = (item["projectId"].as_str(), item["taskId"].as_str())
                && task(&state, project, id).await.is_ok()
            {
                visible.push(item);
            }
        }
        *items = visible;
    }
    Json(page)
}
