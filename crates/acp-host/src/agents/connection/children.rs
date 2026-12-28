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

    pub(super) fn route(&mut self, root: &str, parent: &str, u: &Value) -> Option<Arc<Value>> {
        // 每棵子会话树仅绑定一个根会话。先确认父级再接受公告，禁止重挂已有节点或引用根节点形成环。
        if parent != root && !self.0.contains_key(parent) {
            return None;
        }
        let kind = u["sessionUpdate"].as_str()?;
        let id = match kind {
            "subagent_update" => u["sessionId"].as_str()?,
            "subagent_spawned" | "subagent_state_update" => u["subagentSessionId"].as_str()?,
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
