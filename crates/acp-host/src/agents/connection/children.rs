use serde_json::{Value, json};
use std::{collections::HashMap, fmt::Write, sync::Arc};

#[derive(Default)]
pub(super) struct Children(HashMap<String, Arc<Value>>);

// 与 Web 端 encodeURIComponent 一致，避免子会话 ID 中的冒号侵入条目命名空间。
fn prefix(id: &str) -> String {
    let mut key = String::from("acp:child:");
    for b in id.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            key.push(b as char);
        } else {
            write!(key, "%{b:02X}").unwrap();
        }
    }
    key.push(':');
    key
}

fn patch(item: &mut Value, key: &str, value: Option<&Value>, mut units: usize) {
    let Some(value) = value else { return };
    let text = value.as_str().unwrap_or_default().trim();
    if text.is_empty() {
        item.as_object_mut().unwrap().shift_remove(key);
        return;
    }
    let end = text
        .char_indices()
        .find_map(|(i, c)| {
            if c.len_utf16() > units {
                return Some(i);
            }
            units -= c.len_utf16();
            None
        })
        .unwrap_or(text.len());
    item[key] = json!(&text[..end]);
}

pub(super) fn content(kind: &str) -> bool {
    matches!(
        kind,
        "agent_message_chunk"
            | "agent_thought_chunk"
            | "user_message_chunk"
            | "tool_call"
            | "tool_call_update"
            | "plan"
            | "plan_update"
            | "plan_removed"
            | "compaction_update"
            | "compaction_summary_chunk"
            | "session_message"
            | "session_message_chunk"
    )
}

impl Children {
    pub(super) fn has_work(&self) -> bool {
        self.0
            .values()
            .any(|card| matches!(card["state"].as_str(), Some("running" | "requires_action")))
    }

    pub(super) fn get(&self, id: &str) -> Option<Arc<Value>> {
        self.0.get(id).cloned()
    }

    // Claude 回放按发送方、接收方各发一份 session_message。只处理已公告的直属父子和
    // 同一调用的双向引用，未配对的普通消息沿用原投影，绝不根据消息内容建立路由。
    pub(super) fn claude_mirror(&self, params: &mut Value) -> bool {
        let u = &params["update"];
        let (Some(sender), Some(recipient), Some(id)) = (
            u["senderSessionId"].as_str(),
            u["recipientSessionId"].as_str(),
            u["messageId"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 1024),
        ) else {
            return false;
        };
        let sending = params["sessionId"] == sender && u["recipientMessageId"] == id;
        let receiving = params["sessionId"] == recipient && u["senderMessageId"] == id;
        if !sending && !receiving {
            return false;
        }
        let [block] = u["content"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
        else {
            return false;
        };
        let Some(text) = block["text"].as_str().filter(|_| block["type"] == "text") else {
            return false;
        };
        if let Some(child) = self
            .0
            .get(recipient)
            .filter(|c| c["parentSessionId"] == sender)
        {
            // 首次委派的消息 ID 就是 Agent 调用 ID。只有完整保留在说明中的提示词才可省略。
            if sending && child.get("parentToolCallId").is_none() {
                params["update"] = json!({"sessionUpdate":"subagent_update","sessionId":recipient,
                    "description":text,"_meta":{"codexly.dev/parentToolCallId":id}});
                return false;
            }
            return sending || (child["parentToolCallId"] == id && child["description"] == text);
        }
        if self
            .0
            .get(sender)
            .is_some_and(|c| c["parentSessionId"] == recipient)
        {
            if receiving {
                return true;
            }
            // 与实时 AIR 的 SubagentHandback 共用消息 ID，再次回放仍落到原条目。
            let u = &mut params["update"];
            u["sessionUpdate"] = json!("agent_message_chunk");
            u["content"] = u["content"][0].take();
        }
        false
    }

    pub(super) fn route(&mut self, root: &str, parent: &str, u: &Value) -> Option<Arc<Value>> {
        // 每棵子会话树仅绑定一个根会话。先确认父级再接受公告，禁止重挂已有节点或引用根节点形成环。
        if parent != root && !self.0.contains_key(parent) {
            return None;
        }
        let kind = u["sessionUpdate"].as_str()?;
        let id = match kind {
            "subagent_update" => u["sessionId"].as_str()?,
            "subagent_spawned" | "subagent_state_update" => u["subagentSessionId"].as_str()?,
            "tool_call" | "tool_call_update" => {
                // Claude AIR 的启动公告没有调用 ID，首个子工具才会带上。只补齐既有归属，
                // 不让后续工具改绑委派，也不把工具参数或其他元数据带入卡片。
                let card = self.0.get_mut(parent)?;
                if card.get("parentToolCallId").is_none()
                    && let Some(call) = u["_meta"]["claudeCode"]["parentToolUseId"].as_str()
                    && !call.is_empty()
                    && call.len() <= 1024
                {
                    Arc::make_mut(card)["parentToolCallId"] = json!(call);
                }
                return Some(card.clone());
            }
            _ if content(kind) => return self.get(parent),
            _ => return None,
        };
        if id.is_empty() || id == root || id == parent || id.encode_utf16().count() > 1024 {
            return None;
        }
        let mut item = match self.0.get(id) {
            Some(old) if old["parentSessionId"] == parent => old.as_ref().clone(),
            None if self.0.len() < 512 => {
                json!({"type":"acp_subagent","id":prefix(id),"sessionId":id,"parentSessionId":parent})
            }
            _ => return None,
        };
        // idle 只代表停止工作。单独保留终止原因，避免失败或取消被显示成成功。
        // 仅改标题时沿用已有结果，新一轮工作开始时清除上一次的错误。
        if kind != "subagent_update" || u.get("state").is_some() {
            let fields = item.as_object_mut()?;
            fields.shift_remove("stopReason");
            fields.shift_remove("errorMessage");
        }
        match kind {
            "subagent_spawned" => {
                patch(&mut item, "title", u.get("name"), 512);
                patch(&mut item, "description", u.get("task"), 2048);
                item["state"] = json!("running");
            }
            "subagent_state_update" => {
                let state = match u["state"].as_str()? {
                    "completed" | "cancelled" | "failed" => "idle",
                    "disconnected" => "unknown",
                    _ => return None,
                };
                item["state"] = json!(state);
                if state == "idle" {
                    item["stopReason"] = u["state"].clone();
                }
            }
            _ => {
                patch(&mut item, "title", u.get("title"), 512);
                patch(&mut item, "description", u.get("description"), 2048);
                // 调用 ID 只供当前回合合并展示，不作为会话路由或授权依据，也不能截断后匹配。
                if let Some(call) = u["_meta"]["codexly.dev/parentToolCallId"].as_str()
                    && !call.is_empty()
                    && call.len() <= 1024
                {
                    item["parentToolCallId"] = json!(call);
                }
                if let Some(state) = u.get("state") {
                    patch(&mut item, "state", Some(&state["state"]), 64);
                    if state["state"] == "idle" {
                        patch(&mut item, "stopReason", state.get("stopReason"), 64);
                        patch(
                            &mut item,
                            "errorMessage",
                            state["error"].get("message"),
                            2048,
                        );
                    }
                }
            }
        }
        let card = Arc::new(item);
        self.0.insert(id.to_owned(), card.clone());
        Some(card)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_child_tool_identifies_only_its_announced_launch() {
        let mut children = Children::default();
        let read = json!({"sessionUpdate":"tool_call","_meta":{"claudeCode":{"parentToolUseId":"launch"}}});
        assert!(children.route("root", "child", &read).is_none());
        let spawn =
            json!({"sessionUpdate":"subagent_spawned","subagentSessionId":"child","name":"检查"});
        children.route("root", "root", &spawn).unwrap();
        children.route("root", "child", &read).unwrap();
        let other =
            json!({"sessionUpdate":"tool_call","_meta":{"claudeCode":{"parentToolUseId":"other"}}});
        let card = children.route("root", "child", &other).unwrap();
        assert_eq!(card["parentToolCallId"], "launch");
        assert!(card.get("_meta").is_none());
    }

    #[test]
    fn preserves_child_outcomes_until_activity_changes() {
        let mut children = Children::default();
        for outcome in ["failed", "cancelled", "completed"] {
            let update = json!({"sessionUpdate":"subagent_state_update","subagentSessionId":"child","state":outcome});
            let child = children.route("root", "root", &update).unwrap();
            assert_eq!(child["state"], "idle");
            assert_eq!(child["stopReason"], outcome);
        }
        let announce = |state: Value| json!({"sessionUpdate":"subagent_update","sessionId":"child","state":state});
        let error = json!({"state":"idle","stopReason":"error","error":{"message":"读取失败","data":"private"}});
        let child = children.route("root", "root", &announce(error)).unwrap();
        assert_eq!(child["stopReason"], "error");
        assert_eq!(child["errorMessage"], "读取失败");
        assert!(!child.to_string().contains("private"));
        let title = json!({"sessionUpdate":"subagent_update","sessionId":"child","title":"审查","_meta":{"codexly.dev/parentToolCallId":"call","private":true}});
        assert_eq!(
            children.route("root", "root", &title).unwrap()["stopReason"],
            "error"
        );
        let child = children
            .route("root", "root", &announce(json!({"state":"running"})))
            .unwrap();
        assert!(child.get("stopReason").is_none() && child.get("errorMessage").is_none());
        assert_eq!(child["parentToolCallId"], "call");
        assert!(child.get("_meta").is_none());
        assert!(children.has_work());
    }
}
