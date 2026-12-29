mod history;
pub(crate) use history::cache::{maintain, update_policy};
pub(crate) use history::{Background, empty_for_rebind, invalidate};
mod interaction;
mod output;
mod title;
mod views;
use crate::transport::Host;
use codexly_service::{local_catalog::project_path, valid_agent_engine, workspace};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
pub(crate) use title::Title;
use tokio_util::sync::CancellationToken;
pub(crate) use views::Views;

// 先区分协议格式错误与业务拒绝。只有合法提交才能向调用方确认未发送，允许按原键重试。
pub(crate) fn valid_request(method: &str, p: &Value) -> bool {
    let text = |key: &str| p[key].as_str().is_some_and(|s| !s.is_empty());
    if !text("taskId") {
        return false;
    }
    if method == "attachment.export" {
        return text("attachmentId")
            && p.get("thumbnail").is_none_or(Value::is_boolean)
            && p.get("range")
                .is_none_or(|v| v.as_str().is_some_and(|s| s.len() <= 128))
            && p.get("maxBytes")
                .is_none_or(|n| n.as_u64().is_some_and(|n| n <= history::SAFE));
    }
    if method == "turn.steer" {
        if !text("turnId") {
            return false;
        }
        if p["queuedSubmissionId"].is_string() {
            return text("queuedSubmissionId");
        }
    } else if p.get("options").is_some() {
        return false;
    }
    let input = &p["input"];
    input["text"].is_string()
        && ["files", "skills", "images", "textAttachments"]
            .iter()
            .all(|key| input[*key].is_array())
        && input
            .get("directories")
            .is_none_or(|dirs| dirs.as_array().is_some_and(|d| d.len() <= 1500))
        && input
            .as_object()
            .is_some_and(|o| o.len() == 5 + usize::from(input.get("directories").is_some()))
}

fn absolute(value: &Value) -> Option<&str> {
    value.as_str().filter(|path| Path::new(path).is_absolute())
}

fn project_scope(scope: &Value) -> Option<bool> {
    let id = scope["id"].as_str().filter(|s| !s.is_empty())?;
    let root = absolute(&scope["rootPath"])?;
    let roots = scope["runtimeWorkspaceRoots"].as_array()?;
    if scope.as_object()?.len() != 4
        || !(1..=32).contains(&roots.len())
        || roots.iter().any(|path| absolute(path).is_none())
    {
        return None;
    }
    let project = match (scope["kind"].as_str()?, id) {
        ("temporary", "temporary") => false,
        ("project", other) if other != "temporary" => true,
        _ => return None,
    };
    if !roots.iter().any(|path| path == root) {
        return None;
    }
    Some(project)
}

pub(crate) async fn authorized_directory(
    host: &Host,
    scope: &Value,
    requested: Option<&str>,
) -> Option<PathBuf> {
    let project = project_scope(scope)?;
    let id = scope["id"].as_str()?;
    let root = absolute(&scope["rootPath"])?;
    let scoped = workspace::canonical_root(root).await.ok()?;
    // 任务的 scope 必须指向项目根。预览入口已将工作树放进 scope，仍要向目录核实其归属。
    let base = if project {
        let row = host.call("project.read", json!({"id":id})).await?;
        let base = workspace::canonical_root(absolute(&row["path"])?)
            .await
            .ok()?;
        if row["id"] != id || (requested.is_some() && scoped != base) {
            return None;
        }
        base
    } else {
        scoped.clone()
    };
    let cwd = match requested {
        Some(path) if path != root => workspace::canonical_root(path).await.ok()?,
        _ => scoped,
    };
    if cwd == base
        || (project
            && workspace::list_worktrees(&base, None)
                .await
                .ok()?
                .worktrees
                .iter()
                .any(|tree| Path::new(&tree.path) == cwd))
    {
        return Some(cwd);
    }
    None
}

pub async fn start(host: &Host, message: Value, cancel: CancellationToken) -> Option<Value> {
    let scope = &message["scope"];
    let params = &message["params"];
    let engine = params["engine"]
        .as_str()
        .filter(|s| codexly_service::valid_agent_engine(s))?;
    let requested = absolute(params.get("workspacePath").unwrap_or(&scope["rootPath"]))?;
    let cwd = tokio::select! {
        biased;
        _ = cancel.cancelled() => return None,
        path = authorized_directory(host, scope, Some(requested)) => project_path(&path?),
    };
    let _foreground = host.agents.foreground(engine);
    let id = uuid::Uuid::new_v4().to_string();
    let seconds = jiff::Timestamp::now().as_second();
    let timestamp = jiff::Timestamp::from_second(seconds)
        .ok()?
        .to_string()
        .replace('Z', ".000Z");
    let project = (scope["kind"] == "project").then_some(&scope["id"]);
    // 一旦发出 task.put 就等待确定回执。取消、超时和拒绝都不能证明写入未发生。
    host.call(
        "task.put",
        json!({
            "id":id,"provider":engine,"projectId":project,"cwd":cwd,"sessionId":null,
            "title":"","status":"idle","archived":false,"pinned":false,"updatedAt":seconds
        }),
    )
    .await?;
    Some(
        json!({"id":id,"engine":engine,"projectId":scope["id"],"workspacePath":cwd,
        "title":"新聊天","pinned":false,"updatedAt":timestamp}),
    )
}

async fn metadata(
    host: &Host,
    scope: &Value,
    id: &str,
    cancel: &CancellationToken,
) -> Option<Value> {
    let task = tokio::select! {biased;_=cancel.cancelled()=>return None,row=host.call("task.read",json!({"id":id}))=>row?};
    let project = if scope["kind"] == "project" {
        &scope["id"]
    } else {
        &Value::Null
    };
    if task["id"] != id
        || task.get("projectId")? != project
        || !valid_agent_engine(task["provider"].as_str()?)
    {
        return None;
    }
    Some(task)
}
