//! 实时与冷读共用任务事件投影。沿用现有历史字段，协议方法和原始响应不进入任务快照。
use super::*;

pub(in crate::agents) const IMPLEMENT_PREFIX: &str = "codexly:plan-implementation:";
pub(in crate::agents) const IMPLEMENT: &str = "Implement the approved plan.";

pub(in crate::agents) fn id(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 1024)
        .ok_or(FAILED)
}

pub(in crate::agents) fn message(kind: &str, id: &str, text: &str) -> Value {
    json!({"sessionUpdate":kind,"messageId":id,"content":{"type":"text","text":text}})
}

fn user(block: &Value) -> Result<Value> {
    match block["type"].as_str().ok_or(FAILED)? {
        "text" => Ok(json!({"type":"text","text":block["text"].as_str().ok_or(FAILED)?})),
        "skill" | "mention" => {
            Ok(json!({"type":"text","text":block["name"].as_str().ok_or(FAILED)?}))
        }
        "image" => {
            if let Some(url) = block["url"].as_str()
                && let Some((mime, data)) = url
                    .strip_prefix("data:")
                    .and_then(|v| v.split_once(";base64,"))
                && matches!(
                    mime,
                    "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                )
            {
                return Ok(json!({"type":"image","mimeType":mime,"data":data}));
            }
            Ok(json!({"type":"text","text":"[图片]"}))
        }
        // 导入的是历史记录。绝不读取线程声明的本地路径或远程 URL。
        "localImage" => Ok(json!({"type":"text","text":"[图片]"})),
        "audio" | "localAudio" => Ok(json!({"type":"text","text":"[音频]"})),
        _ => Err(FAILED),
    }
}

fn tool(item: &Value, kind: &str, done: bool) -> Result<Value> {
    let status = if !done {
        "in_progress"
    } else if matches!(
        item["status"].as_str(),
        Some("failed" | "declined" | "cancelled" | "canceled" | "interrupted")
    ) || item["success"] == false
        || !item["error"].is_null()
    {
        "failed"
    } else {
        "completed"
    };
    let mut update = json!({"sessionUpdate":if done{"tool_call_update"}else{"tool_call"},"toolCallId":id(&item["id"])?,"title":kind,"status":status});
    match kind {
        "commandExecution" => {
            update["title"] = json!(item["command"].as_str().ok_or(FAILED)?);
            update["kind"] = json!("execute");
            update["_meta"] = json!({"codexly.dev/commandOutput":true});
            update["rawInput"] = json!({"command":item["command"],"cwd":item["cwd"]});
            update["rawOutput"] = item["aggregatedOutput"].clone();
        }
        "fileChange" => {
            let mut changes = Vec::new();
            let mut paths = Vec::new();
            for file in item["changes"].as_array().ok_or(FAILED)? {
                let path = file["path"].as_str().ok_or(FAILED)?;
                let diff = file["diff"].as_str().ok_or(FAILED)?;
                paths.push(path);
                let block = match file["kind"]["type"].as_str() {
                    Some("add") => json!({"type":"diff","path":path,"oldText":null,"newText":diff}),
                    Some("delete") => {
                        json!({"type":"diff","path":path,"oldText":diff,"newText":"","_meta":{"codexly.dev/deleted":true}})
                    }
                    _ => {
                        json!({"type":"content","content":{"type":"text","text":diff},"_meta":{"codexly.dev/filePatchPath":path}})
                    }
                };
                changes.push(block);
            }
            update["title"] = json!("apply_patch");
            update["kind"] = json!("edit");
            update["rawInput"] = json!({"paths":paths});
            update["content"] = Value::Array(changes);
        }
        "mcpToolCall" | "dynamicToolCall" => {
            update["title"] = json!(item["tool"].as_str().ok_or(FAILED)?);
            update["rawInput"] = item["arguments"].clone();
            update["rawOutput"] = if !item["error"].is_null() {
                &item["error"]
            } else if kind == "dynamicToolCall" {
                &item["contentItems"]
            } else {
                &item["result"]
            }
            .clone();
        }
        "collabAgentToolCall" => {
            update["title"] = item["tool"].clone();
            update["rawInput"] =
                json!({"prompt":item["prompt"],"receiverThreadIds":item["receiverThreadIds"]});
            update["rawOutput"] = item["agentsStates"].clone();
        }
        "webSearch" => {
            update["rawInput"] = json!({"query":item["query"]});
            update["rawOutput"] = item["results"].clone();
        }
        "imageView" | "imageGeneration" => {
            update["rawInput"] = json!({"path":item["path"]});
            update["rawOutput"] = item["savedPath"].clone();
        }
        "functionCallOutput" => {
            update["title"] = item["name"].clone();
            update["rawOutput"] = item["output"].clone();
        }
        "sleep" => update["rawInput"] = json!({"durationMs":item["durationMs"]}),
        _ => return Err(FAILED),
    }
    Ok(update)
}

pub(in crate::agents) fn project(item: &Value, done: bool) -> Result<Vec<Value>> {
    let key = id(&item["id"])?;
    let kind = item["type"].as_str().ok_or(FAILED)?;
    let body = match kind {
        "userMessage" if done => {
            if let Some(reply) = super::questions::history(item) {
                return Ok(vec![reply]);
            }
            // 计划获准后由客户端续发的内部请求属于同一次操作。重放时也要保留原来的消息边界。
            if item["clientId"].as_str().is_some_and(|id| {
                id.starts_with(IMPLEMENT_PREFIX) || id.starts_with("codex-acp:plan-implementation:")
            }) && item["content"].as_array().is_some_and(|a| {
                a.len() == 1 && a[0]["type"] == "text" && a[0]["text"] == IMPLEMENT
            }) {
                return Ok(vec![]);
            }
            return item["content"]
                .as_array()
                .ok_or(FAILED)?
                .iter()
                .map(|b| {
                    let mut update = json!({"sessionUpdate":"user_message_chunk","messageId":key});
                    update["content"] = user(b)?;
                    Ok(update)
                })
                .collect();
        }
        "agentMessage" | "plan" if done => message(
            "agent_message_chunk",
            key,
            item["text"].as_str().ok_or(FAILED)?,
        ),
        "reasoning" if done => {
            let summary = item["summary"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|v| v.as_str().ok_or(FAILED))
                .collect::<Result<Vec<_>>>()?
                .join("\n\n");
            if summary.is_empty() {
                return Ok(vec![]);
            }
            message("agent_thought_chunk", key, &summary)
        }
        "exitedReviewMode" if done => message(
            "agent_message_chunk",
            key,
            item["review"].as_str().ok_or(FAILED)?,
        ),
        "userMessage" | "agentMessage" | "plan" | "reasoning" | "enteredReviewMode"
        | "exitedReviewMode" | "hookPrompt" | "subAgentActivity" => return Ok(vec![]),
        "contextCompaction" => {
            json!({"sessionUpdate":"compaction_update","compactionId":key,"status":if done{"completed"}else{"in_progress"}})
        }
        other => tool(item, other, done)?,
    };
    Ok(vec![body])
}
