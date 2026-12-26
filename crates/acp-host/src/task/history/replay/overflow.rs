use super::*;
use std::collections::HashMap;

const OMITTED: &str = "\n\n[内容已达到保留上限]";

pub(in crate::task::history) fn prefix(text: &str, mut units: usize) -> &str {
    for (i, ch) in text.char_indices() {
        if units < ch.len_utf16() {
            return &text[..i];
        }
        units -= ch.len_utf16();
    }
    text
}

// 按 serde_json 的字符串转义计费，不为每个增量分配临时 JSON。只在预算耗尽处回退至完整字符。
pub(in crate::task::history) fn json_prefix(text: &str, budget: usize) -> (&str, usize) {
    let mut bytes = 0;
    for (index, byte) in text.bytes().enumerate() {
        let cost = match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 8 | 12 => 2,
            0..=31 => 6,
            _ => 1,
        };
        if bytes + cost > budget {
            let end = text.floor_char_boundary(index);
            return (&text[..end], bytes - (index - end));
        }
        bytes += cost;
    }
    (text, bytes)
}

// 单个附件限制为 1 MiB，按 UTF-16 码元分段以保持旧仓储的命名和边界。
fn parts(
    pending: &mut attachments::Pending,
    files: &mut Vec<Value>,
    name: &str,
    mut body: &str,
) -> Option<()> {
    let mut part = 1;
    while !body.is_empty() {
        let text = prefix(body, 256 * 1024);
        files.push(pending.text(format!("{name}-{part}.txt"), text)?);
        body = &body[text.len()..];
        part += 1;
    }
    Some(())
}

struct Field {
    key: &'static str,
    body: String,
    structured: bool,
    truncated: bool,
}

#[derive(Default)]
pub(in crate::task::history) struct Overflow {
    pub(in crate::task::history) user_anchor: Option<String>,
    fields: HashMap<String, Vec<Field>>,
    bytes: usize,
    inline: usize,
    answer_inline: usize,
    answer_bytes: usize,
    answers: HashMap<String, (String, bool)>,
}

impl Overflow {
    // 仅展示可内联的前缀。某条消息开始写续文后，即使后续增量很短也不能插回前缀。
    pub(super) fn answer<'a>(&mut self, id: &str, text: &'a str) -> Option<&'a str> {
        let mut visible = "";
        if !self.answers.contains_key(id) {
            let (prefix, bytes) = json_prefix(text, 512 * 1024 - self.answer_inline);
            self.answer_inline += bytes;
            if prefix.len() == text.len() {
                return Some(text);
            }
            visible = prefix;
        }
        let (body, truncated) = self.answers.entry(id.to_owned()).or_default();
        if *truncated {
            return Some("");
        }
        let suffix = &text[visible.len()..];
        let available = 12 * 1024 * 1024 - self.answer_bytes;
        let end = suffix.floor_char_boundary(available.min(suffix.len()));
        body.push_str(&suffix[..end]);
        *truncated = end < suffix.len();
        self.answer_bytes += end;
        Some(visible)
    }

    pub(in crate::task::history) fn update(
        &mut self,
        id: &str,
        key: &'static str,
        value: &Value,
        previous: Option<&Value>,
        store_only: bool,
    ) -> Option<Value> {
        // 工具更新替换原字段，不能反复扣减预算或把已过期的输出写进附件。
        if let Some(previous) = previous {
            self.inline -= digest::encode(previous)?.len();
            if let Some(fields) = self.fields.get_mut(id)
                && let Some(i) = fields.iter().position(|f| f.key == key)
            {
                self.bytes -= fields.remove(i).body.len();
                if fields.is_empty() {
                    self.fields.remove(id);
                }
            }
        }
        let encoded = digest::encode(value)?;
        if !store_only && encoded.len() <= 16 * 1024 && self.inline + encoded.len() <= 256 * 1024 {
            self.inline += encoded.len();
            return Some(value.clone());
        }
        let structured = !value.is_string();
        let body = match value.as_str() {
            Some(text) => text,
            None => std::str::from_utf8(&encoded).ok()?,
        };
        let preview = if !store_only && self.inline + 1600 <= 256 * 1024 && !body.is_empty() {
            format!("{}\n…", prefix(body, 256))
        } else {
            "…".to_owned()
        };
        self.inline += serde_json::to_vec(&preview).ok()?.len();
        let remaining = 4 * 1024 * 1024 - self.bytes;
        let truncated = body.len() > remaining;
        // 预算按实际 UTF-8 字节计，截断点退到完整字符边界。附件分片再按 UTF-16 码元处理。
        let kept = &body[..body.floor_char_boundary(remaining.min(body.len()))];
        self.bytes += kept.len();
        self.fields.entry(id.to_owned()).or_default().push(Field {
            key,
            body: kept.to_owned(),
            structured,
            truncated,
        });
        Some(Value::String(preview))
    }

    pub(in crate::task::history) fn materialize(
        &self,
        items: &mut [Value],
        pending: &mut attachments::Pending,
        native: bool,
    ) -> Option<Option<String>> {
        if !native
            && self.fields.is_empty()
            && self.answers.is_empty()
            && !items.iter().any(|item| item.get("attachments").is_some())
        {
            return Some(None);
        }
        let mut anchors = Vec::new();
        for item in items {
            let local = align::local_item(item);
            if local && item["type"] != "tool" && item["type"] != "message" {
                continue;
            }
            // 只有首条用户消息使用原生媒体占位符。引导消息沿用本地正文，附件引用不参与指纹。
            if item["type"] == "message" && item["role"] == "user" {
                let text = if anchors.is_empty() {
                    self.user_anchor
                        .as_deref()
                        .unwrap_or(item["text"].as_str()?)
                } else {
                    item["text"].as_str()?
                };
                anchors.push(json!({"type":"message","role":"user","text":text}));
                continue;
            }
            let mut anchor = item.clone();
            let id = anchor.as_object_mut()?.shift_remove("id")?;
            // 用户媒体还原为原位置的占位符，助手媒体只将去重后的附件 ID 写入指纹。
            if let Some(files) = anchor.as_object_mut()?.shift_remove("attachments") {
                anchor["media"] = Value::Array(
                    files
                        .as_array()?
                        .iter()
                        .map(|file| file["id"].clone())
                        .collect(),
                );
            }
            // 用完整回答对齐回放，续文附件的分块位置不参与指纹。
            if let Some((suffix, truncated)) = self.answers.get(id.as_str()?) {
                let Value::String(text) = &mut anchor["text"] else {
                    return None;
                };
                text.push_str(suffix);
                if *truncated {
                    text.push_str(OMITTED);
                    item["text"] = json!(format!("{}{OMITTED}", item["text"].as_str()?));
                }
                if !suffix.is_empty() {
                    if item.get("attachments").is_none() {
                        item["attachments"] = json!([]);
                    }
                    parts(
                        pending,
                        item["attachments"].as_array_mut()?,
                        "回答续文",
                        suffix,
                    )?;
                }
            }
            if let Some(fields) = self.fields.get(id.as_str()?) {
                let mut files = Vec::new();
                let mut truncated = false;
                for field in fields {
                    // 指纹匹配完整的原始输入输出，不能把预览或本机附件编号写入锚点。
                    anchor[field.key] = if field.truncated {
                        json!(format!("{}{OMITTED}", field.body))
                    } else if field.structured {
                        serde_json::from_str(&field.body).ok()?
                    } else {
                        json!(field.body)
                    };
                    truncated |= field.truncated;
                    let name = if field.key == "input" {
                        "工具输入"
                    } else {
                        "工具输出"
                    };
                    parts(pending, &mut files, name, &field.body)?;
                }
                if truncated {
                    item["output"] = json!(format!(
                        "{}{OMITTED}",
                        item["output"].as_str().unwrap_or_default()
                    ));
                }
                item["outputAttachments"] = Value::Array(files);
            }
            if !local {
                anchors.push(anchor);
            }
        }
        Some(Some(digest::digest(&Value::Array(anchors))?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_prefix_matches_serialized_control_characters_and_utf8() {
        let text = (0..=127).map(char::from).collect::<String>() + "测试😀";
        for budget in 0..=serde_json::to_vec(&text).unwrap().len() {
            let (prefix, bytes) = json_prefix(&text, budget);
            assert_eq!(bytes, serde_json::to_vec(prefix).unwrap().len() - 2);
            assert!(bytes <= budget);
            if let Some(next) = text[prefix.len()..].chars().next() {
                assert!(
                    serde_json::to_vec(&text[..prefix.len() + next.len_utf8()])
                        .unwrap()
                        .len()
                        - 2
                        > budget
                );
            }
        }
    }

    #[test]
    fn inline_answer_uses_the_same_json_budget_for_any_chunk_size() {
        let text = "x".repeat(512 * 1024 - 6);
        let mut overflow = Overflow::default();
        assert_eq!(overflow.answer("a", &text), Some(text.as_str()));
        assert_eq!(overflow.answer("a", "\n😀x"), Some("\n😀"));
        assert_eq!(overflow.answer("a", "z"), Some(""));
        assert_eq!(overflow.answers["a"].0, "xz");
    }

    #[test]
    fn answer_fingerprint_ignores_stream_boundaries_and_counts_json_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let text = "\n😀".repeat(100_000);
        let digest = |chunks: &[&str]| {
            let mut turn = Turn::default();
            turn.append_user("问题").unwrap();
            turn.start_reply(1).unwrap();
            for chunk in chunks {
                turn.items.message("assistant", Some("a"), chunk).unwrap();
            }
            let mut pending = attachments::Pending::new(dir.path(), "task".into());
            let entry = turn.entry(1, &mut pending).unwrap();
            let reply = &entry["turn"]["items"][1];
            assert!(
                reply["attachments"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
            );
            assert!(serde_json::to_vec(&reply["text"]).unwrap().len() <= 512 * 1024 + 2);
            entry["replayFingerprint"].clone()
        };
        assert_eq!(
            digest(&[&text]),
            digest(&[&text[..400_000], &text[400_000..]])
        );
    }

    #[test]
    fn history_tool_retention_tracks_replaced_and_truncated_values() {
        let dir = tempfile::tempdir().unwrap();
        let mut pending = attachments::Pending::new(dir.path(), "test".to_owned());
        let mut extra = Overflow::default();
        let big = Value::String("a".repeat(4 * 1024 * 1024));
        let old = extra.update("t", "input", &big, None, false).unwrap();
        let input = extra
            .update("t", "input", &json!(true), Some(&old), false)
            .unwrap();
        let output = extra
            .update(
                "t",
                "output",
                &Value::String("🙂".repeat(1024 * 1024 + 1)),
                None,
                false,
            )
            .unwrap();
        let mut items = [json!({"type":"tool","id":"t","input":input,"output":output})];
        assert!(
            extra
                .materialize(&mut items, &mut pending, false)
                .unwrap()
                .is_some()
        );
        let files = items[0]["outputAttachments"].as_array().unwrap();
        assert_eq!(files.len(), 8);
        assert_eq!(files[0]["name"], "工具输出-1.txt");
        assert_eq!(files[7]["size"], 524288);
        assert!(items[0]["output"].as_str().unwrap().ends_with(OMITTED));
    }
}
