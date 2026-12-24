use crate::transport::Host;
use codexly_service::{local_catalog::project_path, valid_agent_engine, workspace};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

fn absolute(value: &Value) -> Option<&str> {
    value.as_str().filter(|path| Path::new(path).is_absolute())
}

async fn authorized_directory(host: &Host, scope: &Value, requested: &str) -> Option<PathBuf> {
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
    let base = workspace::canonical_root(root).await.ok()?;
    // 目录是项目归属的权威来源，不能仅凭调用方给出的工作树清单扩大授权。
    if project {
        let row = host.call("project.read", json!({"id":id})).await?;
        if row["id"] != id
            || workspace::canonical_root(absolute(&row["path"])?)
                .await
                .ok()?
                != base
        {
            return None;
        }
    }
    if !roots.iter().any(|path| path == root) {
        return None;
    }
    if requested == root {
        return Some(base);
    }
    let cwd = workspace::canonical_root(requested).await.ok()?;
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
        .filter(|s| valid_agent_engine(s))?;
    let requested = absolute(params.get("workspacePath").unwrap_or(&scope["rootPath"]))?;
    let cwd = tokio::select! {
        biased;
        _ = cancel.cancelled() => return None,
        path = authorized_directory(host, scope, requested) => project_path(&path?),
    };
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
