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

fn summary(body: &str) -> String {
    let head = body.floor_char_boundary(body.len().min(256));
    let tail = body.ceil_char_boundary(body.len().saturating_sub(512));
    if head >= tail {
        body.to_owned()
    } else {
        format!("{}\n…\n{}", &body[..head], &body[tail..])
    }
}

struct Field {
    key: &'static str,
    body: String,
    structured: bool,
    truncated: bool,
    saved_preview: Option<String>,
}

#[derive(Default)]
pub(in crate::task::history) struct Overflow {
    pub(in crate::task::history) user_anchor: Option<String>,
    pub(in crate::task::history) archives: archives::Archives,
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
            self.archives.append(id, "answer", text);
            return Some("");
        }
        let suffix = &text[visible.len()..];
        let available = 12 * 1024 * 1024 - self.answer_bytes;
        let end = suffix.floor_char_boundary(available.min(suffix.len()));
        body.push_str(&suffix[..end]);
        *truncated = end < suffix.len();
        if *truncated {
            self.archives.append(id, "answer", &suffix[end..]);
        }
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
            self.archives.remove(id, key);
            self.inline -= digest::encode(previous)?.len();
            if let Some(fields) = self.fields.get_mut(id)
                && let Some(i) = fields.iter().position(|f| f.key == key)
            {
                let old = fields.remove(i);
                self.bytes -= old.body.len();
                if let Some(text) = old.saved_preview {
                    self.inline -= serde_json::to_vec(&text).ok()?.len();
                }
                if fields.is_empty() {
                    self.fields.remove(id);
                }
            }
        }
        // 长字符串已可确定不能内联，无需为计费先构造另一份转义后的完整 JSON。
        let encoded = if value
            .as_str()
            .is_some_and(|s| store_only || s.len() > 16 * 1024)
        {
            None
        } else {
            Some(digest::encode(value)?)
        };
        if !store_only
            && let Some(encoded) = &encoded
            && encoded.len() <= 16 * 1024
            && self.inline + encoded.len() <= 256 * 1024
        {
            self.inline += encoded.len();
            return Some(value.clone());
        }
        let structured = !value.is_string();
        let body = match value.as_str() {
            Some(text) => text,
            None => std::str::from_utf8(encoded.as_deref()?).ok()?,
        };
        let remaining = 4 * 1024 * 1024 - self.bytes;
        let truncated = body.len() > remaining;
        // 旧预算只约束回放指纹和内存。原文单独落盘，已按增量归档的命令不能再写一遍预览。
        if (truncated || (store_only && body.len() > 128 * 1024))
            && !self.archives.contains(id, key)
        {
            self.archives.append(id, key, body);
        }
        let preview = if !store_only && self.inline + 1600 <= 256 * 1024 && !body.is_empty() {
            if truncated && body.len() > 512 {
                summary(body)
            } else {
                format!("{}\n…", prefix(body, 256))
            }
        } else {
            "…".to_owned()
        };
        self.inline += serde_json::to_vec(&preview).ok()?.len();
        // 预算按实际 UTF-8 字节计，截断点退到完整字符边界。附件分片再按 UTF-16 码元处理。
        let kept = &body[..body.floor_char_boundary(remaining.min(body.len()))];
        self.bytes += kept.len();
        // 按回合预算另存短预览。指纹额度耗尽后仍能在详情中看到命令末尾的错误。
        let saved_preview =
            (store_only && self.archives.contains(id, key) && self.inline + 4700 <= 256 * 1024)
                .then(|| summary(body));
        if let Some(text) = &saved_preview {
            self.inline += serde_json::to_vec(text).ok()?.len();
        }
        self.fields.entry(id.to_owned()).or_default().push(Field {
            key,
            body: kept.to_owned(),
            structured,
            truncated,
            saved_preview,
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
                if !suffix.is_empty() || *truncated {
                    if item.get("attachments").is_none() {
                        item["attachments"] = json!([]);
                    }
                    parts(
                        pending,
                        item["attachments"].as_array_mut()?,
                        "回答续文",
                        suffix,
                    )?;
                    if *truncated {
                        // 保持既有回放指纹可对齐；超出旧续文预算的部分仍可从末尾附件取得。
                        text.push_str(OMITTED);
                        if self
                            .archives
                            .save(
                                id.as_str()?,
                                "answer",
                                "回答续文-后续",
                                pending,
                                item["attachments"].as_array_mut()?,
                            )
                            .is_none()
                        {
                            item["text"] =
                                json!(format!("{}\n[部分回答未能保存]", item["text"].as_str()?));
                        }
                    }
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
                    let name = if field.key == "input" {
                        "工具输入"
                    } else {
                        "工具输出"
                    };
                    if self.archives.contains(id.as_str()?, field.key) {
                        let name = if field.saved_preview.is_some() {
                            "完整命令输出"
                        } else {
                            name
                        };
                        let failed = self
                            .archives
                            .save(id.as_str()?, field.key, name, pending, &mut files)
                            .is_none();
                        // 完成回合也会作为项目事件广播。首尾同样只通过受控附件按需读取。
                        if let Some(text) = &field.saved_preview {
                            let preview = if failed {
                                format!("{text}\n[部分工具内容未能保存]")
                            } else {
                                text.clone()
                            };
                            if let Some(file) = pending.text("工具输出-1.txt".into(), &preview)
                            {
                                files.push(file);
                            } else {
                                truncated |= failed;
                            }
                        } else {
                            truncated |= failed;
                        }
                    } else {
                        parts(pending, &mut files, name, &field.body)?;
                    }
                }
                if truncated {
                    item["output"] = json!(format!(
                        "{}\n[部分工具内容未能保存]",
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
    fn history_keeps_the_full_log_across_flushes_and_commit_retries() {
        let dir = tempfile::tempdir().unwrap();
        let mut pending = attachments::Pending::new(dir.path(), "t".into());
        let mut items = items::Items::default();
        let hub = output::Outputs::default();
        let live = Some((&hub, "p", "t"));
        let call = json!({"toolCallId":"c","sessionUpdate":"tool_call","kind":"execute","_meta":{"codexly.dev/commandOutput":true}});
        items.tool(&call, live).unwrap();
        let text = "开始🌱".repeat(30000);
        for _ in 0..2 {
            items.delta(&hub, &call, &json!(text));
            items.overflow.archives.flush(dir.path());
        }
        items.delta(&hub, &call, &json!("最终"));
        items
            .tool(
                &json!({"toolCallId":"c","status":"failed","rawOutput":format!("{text}{text}最终错误")}),
                live,
            )
            .unwrap();
        let overflow = std::mem::take(&mut items.overflow);
        let entries = items.finish();
        assert_eq!(entries[0]["output"], "…");
        for _ in 0..2 {
            let mut saved = entries.clone();
            overflow
                .materialize(&mut saved, &mut pending, false)
                .unwrap();
            assert_eq!(saved[0]["output"], "…");
            assert!(!saved[0].to_string().contains("最终错误"));
            assert_eq!(saved[0]["outputAttachments"][1]["name"], "工具输出-1.txt");
            assert_eq!(
                saved[0]["outputAttachments"][0]["size"],
                text.len() * 2 + "最终错误".len()
            );
        }
        pending.publish(false).unwrap().commit();
        let expected = format!("{text}{text}最终错误");
        let hash = |data: &str| encode_lower_hex(Sha256::digest(data.as_bytes()));
        let blob = dir
            .path()
            .join("content-attachments/blobs")
            .join(hash("t"))
            .join(hash(&expected));
        assert_eq!(fs::read_to_string(blob).unwrap(), expected);
    }

    #[test]
    fn failed_spool_keeps_preview_and_warns_without_claiming_a_complete_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut pending = attachments::Pending::new(dir.path(), "t".into());
        let mut overflow = Overflow::default();
        let result = json!(format!("{}最终错误", "a".repeat(150000)));
        let view = overflow.update("c", "output", &result, None, true).unwrap();
        overflow.archives.flush(&dir.path().join("missing"));
        let mut saved = [json!({"type":"tool","id":"c","output":view})];
        overflow
            .materialize(&mut saved, &mut pending, false)
            .unwrap();
        assert_eq!(saved[0]["outputAttachments"].as_array().unwrap().len(), 1);
        let preview = &saved[0]["outputAttachments"][0];
        assert_eq!(preview["kind"], "text");
        pending.publish(false).unwrap().commit();
        let task = encode_lower_hex(Sha256::digest(b"t"));
        let record = attachments::reference(
            &dir.path().join("content-attachments"),
            &task,
            preview["id"].as_str().unwrap(),
        )
        .unwrap();
        let blob = dir
            .path()
            .join("content-attachments/blobs")
            .join(task)
            .join(record["blobKey"].as_str().unwrap());
        assert!(
            fs::read_to_string(blob)
                .unwrap()
                .ends_with("最终错误\n[部分工具内容未能保存]")
        );
    }

    #[test]
    fn answer_after_the_old_budget_is_saved_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let mut pending = attachments::Pending::new(dir.path(), "t".into());
        let mut overflow = Overflow {
            answer_inline: 512 * 1024,
            answer_bytes: 12 * 1024 * 1024 - 1,
            ..Overflow::default()
        };
        overflow.answer("a", "a🌱").unwrap();
        overflow.archives.flush(dir.path());
        overflow.answer("a", "尾").unwrap();
        let mut saved = [json!({"type":"message","role":"assistant","id":"a","text":"前文"})];
        overflow
            .materialize(&mut saved, &mut pending, false)
            .unwrap();
        assert_eq!(saved[0]["text"], "前文");
        assert_eq!(saved[0]["attachments"][0]["size"], 1);
        assert_eq!(saved[0]["attachments"][1]["size"], "🌱尾".len());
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
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["name"], "工具输出-1.txt");
        assert_eq!(files[0]["size"], 4 * 1024 * 1024 + 4);
        assert!(items[0]["output"].as_str().unwrap().ends_with("🙂"));
    }
}
