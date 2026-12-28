use crate::{output::Output, *};
use std::collections::HashSet;

// 只认原生 task 记录的父子关系。提示词、task_id 入参和工具输出都可能指向其他会话。
pub fn task_id<'a>(parent: &str, part: &'a Value) -> Option<&'a str> {
    if part["type"] != "tool" || part["tool"] != "task" || part["ignored"] == true {
        return None;
    }
    let meta = &part["state"]["metadata"];
    if meta["parentSessionId"] != parent {
        return None;
    }
    meta["sessionId"]
        .as_str()
        .filter(|id| !matches!(*id, "" | "." | "..") && *id != parent && id.len() <= 1024)
}

pub fn owned(parent: &str, cwd: &Path, record: &Value) -> bool {
    record["parentID"] == parent && Path::new(text(&record["directory"])) == cwd
}

pub fn announce(cx: &Connection, parent: &str, id: &str, part: &Value, state: Value) -> Result<()> {
    let input = &part["state"]["input"];
    // 保留父工具原始输入输出和历史指纹，用同一回合的调用 ID 合并入口。
    notify(
        cx,
        parent,
        json!({
            "sessionUpdate":"subagent_update", "sessionId":id, "state":state,
            "title": input["description"].as_str().unwrap_or(text(&input["subagent_type"])),
            "description":input["prompt"],
            "_meta":{"codexly.dev/parentToolCallId":part["callID"]}
        }),
    )
}

pub fn update(cx: &Connection, parent: &str, id: &str, state: Value) -> Result<()> {
    notify(
        cx,
        parent,
        json!({"sessionUpdate":"subagent_update","sessionId":id,"state":state}),
    )
}

pub fn outcome(info: &Value) -> Value {
    let error = &info["error"];
    if info["metadata"]["interrupted"] == true || error["name"] == "MessageAbortedError" {
        return json!({"state":"idle","stopReason":"cancelled"});
    }
    if !error.is_null() || info["status"] == "error" {
        let message =
            server::error_message(error).unwrap_or_else(|| "CodeFree O 子代理执行失败".into());
        return json!({"state":"idle","stopReason":"error","error":{"code":-32603,"message":message}});
    }
    match text(&info["finish"]) {
        "length" => json!({"state":"idle","stopReason":"max_tokens"}),
        "content-filter" => json!({"state":"idle","stopReason":"refusal"}),
        "stop" => json!({"state":"idle","stopReason":"end_turn"}),
        _ if info["status"] == "completed" => json!({"state":"idle","stopReason":"end_turn"}),
        _ => json!({"state":"unknown"}),
    }
}

pub fn final_state(task: &Value, child: Value) -> Value {
    if child["state"] == "idle"
        && (task["status"] == "completed" || child["stopReason"] == "cancelled")
    {
        child
    } else {
        outcome(task)
    }
}

pub struct Child<'a> {
    pub output: Output<'a>,
    pub state: Value,
}

pub async fn replay(
    cx: &Connection,
    session: &Session,
    children: &mut Option<HashSet<String>>,
    part: &Value,
    id: &str,
) -> Result<()> {
    let Session {
        server,
        cwd,
        id: parent,
        ..
    } = session;
    // 首次遇到委派才查一次原生子会话目录。即使分支复制了工具记录，也不能跨父会话或工作目录取正文。
    if children.is_none() {
        let path = format!("{}/children", session_path(parent)?);
        let mut ids = HashSet::new();
        if let Ok(Ok(records)) = timeout(Duration::from_secs(5), server.get(&path, cwd)).await {
            for record in array(&records) {
                if owned(parent, cwd, record)
                    && let Ok(id) = string(&record["id"])
                {
                    ids.insert(id.to_owned());
                }
            }
        }
        *children = Some(ids);
    }
    if !children.as_mut().is_some_and(|ids| ids.remove(id)) {
        return Ok(());
    }
    // 子会话可能已被单独删除。保留父工具回执，不能因此丢掉整个主会话的历史。
    let path = format!("{}/message", session_path(id)?);
    let Ok(Ok(Value::Array(messages))) =
        timeout(Duration::from_secs(5), server.get(&path, cwd)).await
    else {
        return Ok(());
    };
    let last = messages
        .iter()
        .rev()
        .find(|m| m["info"]["role"] == "assistant");
    let state = final_state(
        &part["state"],
        last.map(|m| outcome(&m["info"])).unwrap_or_default(),
    );
    announce(cx, parent, id, part, state)?;
    let mut output = Output::new(cx, id, cwd);
    // 用户消息是父工具已提供的委派指令，不能当作子代理的回答再次发送。
    for msg in messages.iter().filter(|m| m["info"]["role"] == "assistant") {
        for part in array(&msg["parts"]) {
            output.part(part, false)?;
        }
        tokio::task::yield_now().await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_receipts_do_not_override_child_failures_or_cancellation() {
        let done = json!({"status":"completed"});
        let error = outcome(&json!({"error":{"data":{"message":"读取失败","private":"secret"}}}));
        assert_eq!(
            final_state(&done, error),
            json!({
                "state":"idle","stopReason":"error","error":{"code":-32603,"message":"读取失败"}
            })
        );
        for info in [
            json!({"error":{"name":"MessageAbortedError"}}),
            json!({"status":"error","metadata":{"interrupted":true},"error":"Tool execution aborted"}),
        ] {
            assert_eq!(outcome(&info)["stopReason"], "cancelled");
        }
        assert_eq!(outcome(&json!({"status":"running"}))["state"], "unknown");
    }
}
