//! 子线程的原生身份、工具关联和结果由实时与历史投影共用。普通工具的目标 ID 不能证明归属。
use super::*;
use codex::items::id;

pub(in crate::agents::connection) fn parent(thread: &Value) -> Option<&str> {
    let parent = id(&thread["parentThreadId"]).ok()?;
    let child = id(&thread["id"]).ok()?;
    let spawn = &thread["source"]["subAgent"]["thread_spawn"];
    (child != parent
        && spawn["parent_thread_id"] == parent
        && thread["status"]["type"] != "notLoaded")
        .then_some(parent)
}

pub(in crate::agents::connection) fn receivers(item: &Value) -> impl Iterator<Item = &str> {
    item["receiverThreadIds"]
        .as_array()
        .into_iter()
        .flatten()
        .take(512)
        .filter_map(|v| id(v).ok())
}

pub(in crate::agents::connection) fn state(status: &str) -> Value {
    match status {
        "completed" => json!({"state":"idle","stopReason":"completed"}),
        "interrupted" | "shutdown" => json!({"state":"idle","stopReason":"cancelled"}),
        "failed" | "errored" | "notFound" => json!({"state":"idle","stopReason":"failed"}),
        "started" | "running" | "pendingInit" | "inProgress" => json!({"state":"running"}),
        _ => json!({"state":"unknown"}),
    }
}

pub(in crate::agents::connection) fn announcement(child: &str) -> Value {
    json!({"sessionUpdate":"subagent_update","sessionId":child})
}

pub(in crate::agents::connection) fn metadata(update: &mut Value, thread: &Value) {
    if let Some(title) = thread["agentNickname"]
        .as_str()
        .or_else(|| thread["agentRole"].as_str())
    {
        update["title"] = json!(title);
    }
}

pub(in crate::agents::connection) fn activity(item: &Value, parent: &str) -> Vec<Value> {
    match item["type"].as_str() {
        Some("subAgentActivity") => {
            let Ok(child) = id(&item["agentThreadId"]) else {
                return vec![];
            };
            let path = item["agentPath"]
                .as_str()
                .unwrap_or_default()
                .trim_matches('/');
            if path == "root" || path.is_empty() {
                return vec![];
            }
            let mut update = announcement(child);
            update["title"] = json!(path.rsplit('/').next());
            if let Some(kind @ ("started" | "interrupted" | "completed")) = item["kind"].as_str() {
                update["state"] = state(kind);
            }
            vec![update]
        }
        Some("collabAgentToolCall") if item["senderThreadId"] == parent => receivers(item)
            .map(|child| {
                let mut update = announcement(child);
                if item["tool"] == "spawnAgent" {
                    if let Some(prompt) = item["prompt"].as_str() {
                        update["description"] =
                            json!(prompt.chars().take(2048).collect::<String>());
                    }
                    update["_meta"] = json!({"codexly.dev/parentToolCallId":id(&item["id"]).ok()});
                }
                if let Some(status) = item["agentsStates"][child]["status"].as_str() {
                    update["state"] = state(status);
                }
                update
            })
            .collect(),
        _ => vec![],
    }
}
