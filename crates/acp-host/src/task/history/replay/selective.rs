use super::*;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy)]
pub(in crate::task::history) enum Repair {
    Tools,
    Boundaries,
}

fn tool(item: &Value) -> bool {
    item["type"] == "tool"
        && item["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("acp:tool:"))
}

fn messages<'a>(
    items: &'a [Value],
    role: &'static str,
) -> impl Iterator<Item = (usize, &'a Value)> {
    items.iter().enumerate().filter(move |(_, item)| {
        item["type"] == "message"
            && item["role"] == role
            && item["id"].as_str().is_some_and(|id| {
                !id.starts_with("acp:child:") && !id.starts_with("acp:delegation:")
            })
    })
}

fn merged(turn: &Value) -> Option<usize> {
    let items = turn["items"].as_array()?;
    let mut assistants = messages(items, "assistant");
    let (index, message) = assistants.next()?;
    (turn["status"] == "completed"
        && assistants.next().is_none()
        && message.get("phase").is_none()
        && message["id"]
            .as_str()?
            .starts_with("acp:message:assistant:local-")
        && ["attachments", "questions"].iter().all(|key| {
            message
                .get(key)
                .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty))
        })
        && items[index + 1..].iter().any(|v| v["type"] == "tool"))
    .then_some(index)
}

impl Repair {
    pub(in crate::task::history) fn needed(self, turn: &Value) -> bool {
        if turn["acpBackground"] == true {
            return false;
        }
        match self {
            Self::Tools => {
                let Some(items) = turn["items"].as_array() else {
                    return false;
                };
                let ids: HashSet<_> = items.iter().filter_map(|v| v["id"].as_str()).collect();
                items.iter().any(|v| {
                    tool(v)
                        && (matches!(v["name"].as_str(), Some("Tool" | ""))
                            || (v["status"] == "completed"
                                && v["output"] == "Edit applied successfully."
                                && !ids.contains(
                                    format!("{}:files", v["id"].as_str().unwrap_or_default())
                                        .as_str(),
                                )))
                })
            }
            Self::Boundaries => merged(turn).is_some(),
        }
    }
}

// 只比较主会话的正文。Antigravity 会重新分配工具 ID，不能用它判断回合身份。
fn text(items: &[Value], role: &'static str) -> Option<String> {
    messages(items, role)
        .map(|(_, v)| v["text"].as_str())
        .collect()
}

pub(super) enum Native<'a> {
    Tools(HashMap<&'a str, &'a Value>),
    Boundaries { user: &'a str, assistant: String },
}

impl<'a> Native<'a> {
    pub(super) fn new(mode: Repair, items: &'a [Value]) -> Option<Self> {
        match mode {
            Repair::Tools => {
                let tools: HashMap<_, _> = items
                    .iter()
                    .filter(|v| tool(v))
                    .filter_map(|v| Some((v["id"].as_str()?, v)))
                    .collect();
                (!tools.is_empty()).then_some(Self::Tools(tools))
            }
            Repair::Boundaries => {
                let mut users = messages(items, "user");
                let user = users.next()?.1["text"].as_str()?;
                if users.next().is_some() {
                    return None;
                }
                Some(Self::Boundaries {
                    user,
                    assistant: text(items, "assistant")?,
                })
            }
        }
    }

    pub(super) fn matches(&self, turn: &Value) -> bool {
        if turn["acpBackground"] == true {
            return false;
        }
        let Some(items) = turn["items"].as_array() else {
            return false;
        };
        match self {
            Self::Tools(tools) => items
                .iter()
                .any(|v| tool(v) && v["id"].as_str().is_some_and(|id| tools.contains_key(id))),
            Self::Boundaries { user, assistant } => {
                let mut users = messages(items, "user");
                users.next().is_some_and(|(_, v)| v["text"] == *user)
                    && users.next().is_none()
                    && text(items, "assistant").as_ref() == Some(assistant)
            }
        }
    }

    pub(super) fn apply(&self, turn: &mut Value, next: &[Value]) -> Option<bool> {
        match self {
            Self::Tools(tools) => {
                // 同一调用只补缺失标题和差异卡片，保留本地输入、输出、终态和附件。
                let items = turn["items"].as_array_mut()?;
                let mut changed = false;
                for item in items.iter_mut().filter(|v| tool(v)) {
                    if matches!(item["name"].as_str(), Some("Tool" | ""))
                        && let Some(native) = tools.get(item["id"].as_str()?)
                        && let Some(name) = native["name"]
                            .as_str()
                            .filter(|s| !s.is_empty() && *s != "Tool")
                    {
                        item["name"] = json!(name);
                        changed = true;
                    }
                }
                let count = items.len();
                align::supplement(items, next)?;
                Some(changed || count != items.len())
            }
            Self::Boundaries { .. } => {
                let Some(index) = merged(turn) else {
                    return Some(false);
                };
                let mut replies: Vec<_> = messages(next, "assistant").map(|(_, v)| v).collect();
                let Some(last) = replies
                    .pop()
                    .filter(|v| v["text"].as_str().is_some_and(|t| !t.is_empty()))
                else {
                    return Some(false);
                };
                let items = turn["items"].as_array_mut()?;
                let mut original = items.remove(index);
                let id = original["id"].as_str()?;
                // 进度段留在原工具之前，最终回答沿用原消息 ID 和其他元数据。
                items.splice(index..index, replies.into_iter().enumerate().map(|(i,v)|json!({
                    "type":"message","id":format!("{id}:progress:{i}"),"role":"assistant","phase":"commentary","text":v["text"]
                })));
                original["phase"] = json!("final_answer");
                original["text"] = last["text"].clone();
                items.push(original);
                Some(true)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_selective_skips_complete_tools_and_rich_assistant_messages() {
        let mut turn = json!({"status":"completed","items":[
            {"id":"acp:message:assistant:local-1","type":"message","role":"assistant","text":"答复"},
            {"id":"acp:tool:edit","type":"tool","name":"编辑","status":"completed","output":"Edit applied successfully."}
        ]});
        assert!(Repair::Tools.needed(&turn));
        assert!(Repair::Boundaries.needed(&turn));
        turn["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"acp:tool:edit:files","type":"file_change"}));
        assert!(!Repair::Tools.needed(&turn));
        for key in ["questions", "attachments"] {
            let mut rich = turn.clone();
            rich["items"][0][key] = json!([{"id":"keep"}]);
            assert!(!Repair::Boundaries.needed(&rich));
        }
        turn["items"][0]["phase"] = json!("final_answer");
        assert!(!Repair::Boundaries.needed(&turn));
        turn["items"][1]["name"] = json!("Tool");
        turn["acpBackground"] = json!(true);
        assert!(!Repair::Tools.needed(&turn));
    }
}
