use super::*;
use std::borrow::Cow;

const LIMIT: usize = 32 * 1024;
const TRUNCATED: &str = "\n\n[摘要已截断]";

fn text(block: &Value) -> Option<Cow<'_, str>> {
    Some(match block["type"].as_str()? {
        "text" => Cow::Borrowed(block["text"].as_str()?),
        "resource_link" => Cow::Owned(format!(
            "[{}]({})",
            block["name"].as_str()?,
            block["uri"].as_str()?
        )),
        "resource" => Cow::Borrowed(block["resource"]["text"].as_str().unwrap_or("[资源]")),
        "image" => Cow::Borrowed("[图片]"),
        "audio" => Cow::Borrowed("[音频]"),
        _ => return None,
    })
}

pub(in crate::task::history) fn terminal(item: &Value) -> bool {
    item["type"] == "compaction"
        && matches!(
            item["status"].as_str(),
            Some("completed" | "failed" | "cancelled")
        )
}

impl Items {
    // 同一回合共用摘要预算。按 Unicode 字符边界截断，每个 ID 最多追加一次提示。
    fn summary<'a>(&mut self, id: &str, value: Cow<'a, str>) -> Cow<'a, str> {
        if self.truncated.contains(id) {
            return Cow::Borrowed("");
        }
        let available = LIMIT - self.summary_bytes;
        let kept = if value.len() <= available {
            value
        } else {
            self.truncated.insert(id.to_owned());
            let Some(end) = available.checked_sub(TRUNCATED.len()) else {
                return Cow::Borrowed("");
            };
            Cow::Owned(format!(
                "{}{TRUNCATED}",
                &value[..value.floor_char_boundary(end)]
            ))
        };
        self.summary_bytes += kept.len();
        kept
    }

    // 会话消息和压缩摘要各自按原生 ID 占据一个位置，不改变匿名助手回复的分组。
    pub(in crate::task::history) fn notice(
        &mut self,
        u: &Value,
        mut emit: impl FnMut(&str, &Value, Option<&str>) -> Option<()>,
    ) -> Option<()> {
        let kind = u["sessionUpdate"].as_str()?;
        let compact = kind.starts_with("compaction_");
        if !compact && u.get("content").is_none() {
            return Some(());
        }
        let (key, prefix, field) = if compact {
            ("compactionId", "acp:compaction:", "summary")
        } else {
            ("messageId", "acp:delegation:", "text")
        };
        let native = u[key]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)?;
        let id = format!("{}{prefix}{native}", self.scope);
        if !self.entries.contains_key(&id) {
            let initial = if compact {
                json!({"type":"compaction","id":id,"status":"in_progress"})
            } else {
                json!({"type":"message","id":id,"role":"assistant","phase":"commentary","text":""})
            };
            self.put(id.clone(), initial)?;
            if kind.ends_with("_chunk") {
                emit("item.started", &self.entries[&id], None)?;
            }
        }
        if kind.ends_with("_chunk") {
            let value = text(&u["content"])?;
            let delta = if compact {
                self.summary(&id, value)
            } else {
                value
            };
            if delta.is_empty() {
                return Some(());
            }
            // 增量只计算新增的 JSON 字节，不重复序列化已积累的正文。
            let item = self.entries.get_mut(&id)?;
            if item.get(field).is_none() {
                item[field] = json!("");
                self.bytes += r#","summary":"""#.len();
            }
            self.bytes += serde_json::to_vec(delta.as_ref()).ok()?.len() - 2;
            if self.bytes > TURN {
                return None;
            }
            let Value::String(body) = item.get_mut(field)? else {
                return None;
            };
            body.push_str(&delta);
            return emit(
                if compact {
                    "compaction.summary_delta"
                } else {
                    "message.delta"
                },
                item,
                Some(&delta),
            );
        }
        let mut item = self.entries.get(&id)?.clone();
        if compact {
            item["status"] = json!(u["status"].as_str()?);
            if let Some(error) = u.get("error") {
                item["error"] = if error.is_null() {
                    Value::Null
                } else {
                    json!(overflow::prefix(error.as_str()?, 8192))
                };
            }
        }
        // 省略字段保留旧值，null 显式清空。完整内容替换旧分块前先归还预算。
        if let Some(blocks) = u.get(if compact { "summary" } else { "content" }) {
            if compact {
                self.summary_bytes -= item[field].as_str().map_or(0, str::len);
                self.truncated.remove(&id);
            }
            let mut body = String::new();
            if !blocks.is_null() {
                for (index, block) in blocks.as_array()?.iter().enumerate() {
                    let value = text(block)?;
                    if compact {
                        body.push_str(&self.summary(&id, value));
                    } else {
                        if index > 0 {
                            body.push('\n');
                        }
                        body.push_str(&value);
                        if body.len() > TURN {
                            return None;
                        }
                    }
                }
            }
            item[field] = Value::String(body);
        }
        self.put(id.clone(), item)?;
        let item = &self.entries[&id];
        emit(
            if terminal(item) {
                "item.completed"
            } else {
                "item.started"
            },
            item,
            None,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_compaction_truncates_once_and_reclaims_budget() {
        let mut items = Items::default();
        let chunk = |id: &str, text: &str| json!({"sessionUpdate":"compaction_summary_chunk","compactionId":id,"content":{"type":"text","text":text}});
        let mut deltas = Vec::new();
        let mut emit = |_: &str, _: &Value, text: Option<&str>| {
            if let Some(delta) = text {
                deltas.push(delta.to_owned());
            }
            Some(())
        };
        items
            .notice(&chunk("a", &"🙂".repeat(LIMIT / 4 + 1)), &mut emit)
            .unwrap();
        items.notice(&chunk("a", "后续"), &mut emit).unwrap();
        items.notice(&chunk("b", "另一个摘要"), &mut emit).unwrap();
        items.notice(&json!({"sessionUpdate":"compaction_update","compactionId":"a","status":"failed","error":"错误"}),&mut emit).unwrap();
        assert!(
            items.entries["acp:compaction:a"]["summary"]
                .as_str()
                .unwrap()
                .ends_with(TRUNCATED)
        );
        items.notice(&json!({"sessionUpdate":"compaction_update","compactionId":"a","status":"completed","summary":null,"error":null}),&mut emit).unwrap();
        items.notice(&chunk("c", "新摘要"), &mut emit).unwrap();
        assert_eq!(deltas.len(), 2);
        assert!(deltas[0].len() <= LIMIT);
        assert_eq!(deltas[1], "新摘要");
        assert_eq!(items.entries["acp:compaction:a"]["summary"], "");
        assert_eq!(items.entries["acp:compaction:a"]["error"], Value::Null);
    }
}
