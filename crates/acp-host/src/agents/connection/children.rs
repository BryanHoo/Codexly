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

    pub(super) fn route(
        &mut self,
        root: &str,
        parent: &str,
        u: &Value,
    ) -> Option<(Arc<Value>, Value)> {
        // 每棵子会话树仅绑定一个根会话。先确认父级再接受公告，禁止重挂已有节点或引用根节点形成环。
        if parent != root && !self.0.contains_key(parent) {
            return None;
        }
        let kind = u["sessionUpdate"].as_str()?;
        let id = match kind {
            "subagent_update" => u["sessionId"].as_str()?,
            "subagent_spawned" | "subagent_state_update" => u["subagentSessionId"].as_str()?,
            _ if content(kind) => return Some((self.0.get(parent)?.clone(), u.clone())),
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
                patch(&mut item, "state", Some(&json!(state)), 64);
            }
            _ => {
                patch(&mut item, "title", u.get("title"), 512);
                patch(&mut item, "description", u.get("description"), 2048);
                patch(&mut item, "state", u.get("state").map(|s| &s["state"]), 64);
            }
        }
        let card = Arc::new(item);
        self.0.insert(id.to_owned(), card.clone());
        Some((card, Value::Null))
    }
}
