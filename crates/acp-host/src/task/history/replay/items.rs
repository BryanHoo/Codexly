mod content;
mod notices;
use super::*;
pub(in crate::task::history) use notices::terminal;
use serde_json::Map;

#[derive(Default)]
pub(in crate::task::history) struct Items {
    // preserve_order 保持首次出现的位置，后续更新按原生 ID 原位合并。
    entries: Map<String, Value>,
    pub(in crate::task::history) native_user: Option<String>,
    group: &'static str,
    index: usize,
    scope: String,
    groups: std::collections::HashMap<String, (&'static str, usize)>,
    bytes: usize,
    steering_bytes: usize,
    pub(in crate::task::history) overflow: overflow::Overflow,
    diff_bytes: usize,
    thought_bytes: usize,
    summary_bytes: usize,
    truncated: std::collections::HashSet<String>,
}

fn size(value: &Value) -> Option<usize> {
    Some(serde_json::to_vec(value).ok()?.len())
}

impl Items {
    fn put(&mut self, id: String, value: Value) -> Option<()> {
        let len = size(&value)?;
        if let Some(old) = self.entries.get(&id) {
            if old["type"] != value["type"] {
                return None;
            }
            self.bytes -= size(old)?;
        }
        self.bytes += len;
        if self.bytes > TURN {
            return None;
        }
        self.entries.insert(id, value);
        Some(())
    }

    fn message_key(&mut self, kind: &'static str, id: Option<&str>) -> Option<String> {
        if self.group != kind {
            self.group = kind;
            self.index += 1;
        }
        let prefix = if kind == "assistant" {
            "segment"
        } else {
            "local"
        };
        let key = match id {
            Some(id) => format!("{}acp:message:{kind}:{id}", self.scope),
            None => format!("{}acp:message:{kind}:{prefix}-{}", self.scope, self.index),
        };
        let thought = kind == "thought";
        if !self.entries.contains_key(&key) {
            let item = if thought {
                json!({"id":key,"type":"reasoning","content":"","summary":""})
            } else {
                json!({"id":key,"type":"message","role":if self.scope.is_empty(){kind}else{"assistant"},"text":""})
            };
            self.put(key.clone(), item)?;
        }
        Some(key)
    }

    // 活动快照保留引导全文，落盘时超出内联预算的部分单独保存。提前限制快照，避免已送达后才发现无法记录。
    pub(in crate::task::history) fn check_steer(&self, message: &Value) -> Option<(usize, usize)> {
        let id = message["id"].as_str()?;
        let text = size(&message["text"])?;
        let metadata = size(message)?.checked_sub(text)?;
        if id.is_empty()
            || self.entries.contains_key(id)
            || self.steering_bytes + text > PAGE
            || self.bytes + metadata > TURN
        {
            return None;
        }
        Some((text, metadata))
    }

    pub(in crate::task::history) fn steer(&mut self, message: &Value) -> Option<()> {
        let (text, metadata) = self.check_steer(message)?;
        self.steering_bytes += text;
        self.bytes += metadata;
        // 引导切断匿名助手段，后续增量不能拼回引导之前的回答。
        self.group = "user";
        self.entries
            .insert(message["id"].as_str()?.to_owned(), message.clone());
        Some(())
    }

    pub(super) fn attach(
        &mut self,
        kind: &'static str,
        id: Option<&str>,
        attachment: Value,
    ) -> Option<()> {
        let key = self.message_key(kind, id)?;
        let item = self.entries.get_mut(&key)?;
        if item.get("attachments").is_none() {
            item["attachments"] = json!([]);
        }
        let files = item["attachments"].as_array_mut()?;
        if !files.iter().any(|f| f["id"] == attachment["id"]) {
            self.bytes += size(&attachment)?;
            if self.bytes > TURN {
                return None;
            }
            files.push(attachment);
        }
        Some(())
    }

    // 活动回合复用回放的分组与摘要上限。仅交付新追加的部分，避免逐块复制全部正文。
    pub(in crate::task::history) fn stream(
        &mut self,
        kind: &'static str,
        id: Option<&str>,
        text: &str,
    ) -> Option<(String, Option<Value>, &str)> {
        let count = self.entries.len();
        let key = self.message_key(kind, id)?;
        let initial = (self.entries.len() != count).then(|| self.entries[&key].clone());
        let delta = self.append_text(kind, &key, text)?;
        Some((key, initial, delta))
    }

    pub(super) fn message(
        &mut self,
        kind: &'static str,
        id: Option<&str>,
        text: &str,
    ) -> Option<()> {
        let key = self.message_key(kind, id)?;
        self.append_text(kind, &key, text).map(|_| ())
    }

    fn append_text(&mut self, kind: &str, key: &str, text: &str) -> Option<&str> {
        let thought = kind == "thought";
        // 与 TS 一样按 JSON 转义后的 UTF-8 字节限制公开摘要，跨过上限时只追加一次提示。
        let mut omitted = false;
        let mut text = text;
        if thought {
            const LIMIT: usize = 64 * 1024;
            if self.thought_bytes > LIMIT {
                return Some("");
            }
            let (visible, bytes) = overflow::json_prefix(text, LIMIT - self.thought_bytes);
            omitted = visible.len() < text.len();
            self.thought_bytes = if omitted {
                LIMIT + 1
            } else {
                self.thought_bytes + bytes
            };
            text = visible;
        }
        if kind == "assistant" {
            text = self.overflow.answer(key, text)?;
        }
        self.bytes += text.len();
        if self.bytes > TURN {
            return None;
        }
        let field = if thought { "summary" } else { "text" };
        let Value::String(body) = self.entries.get_mut(key)?.get_mut(field)? else {
            return None;
        };
        let start = body.len();
        body.push_str(text);
        if omitted {
            body.push_str("\n\n[内容已达到保留上限]");
        }
        Some(&body[start..])
    }

    pub(in crate::task::history) fn delta(
        &mut self,
        outputs: &output::Outputs,
        update: &Value,
        delta: &Value,
    ) {
        if let Some(call) = update["toolCallId"].as_str().filter(|s| s.len() <= 1024)
            && let Some(tool) = self.entries.get(&format!("{}acp:tool:{call}", self.scope))
            && let Some(id) = tool["liveOutputId"].as_str()
            && let Some(key) = tool["id"].as_str()
            && let Some(text) = delta.as_str()
        {
            outputs.append(id, text, |body| {
                self.overflow.archives.append(key, "output", body)
            });
        }
    }

    pub(in crate::task::history) fn tool(
        &mut self,
        update: &Value,
        live: Option<(&output::Outputs, &str, &str)>,
    ) -> Option<(&Value, Option<&Value>)> {
        let call = update["toolCallId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)?;
        let id = format!("{}acp:tool:{call}", self.scope);
        let old = self.entries.get(&id);
        if old.is_some_and(|item| item["type"] != "tool") {
            return None;
        }
        // 仅新建工具切断匿名助手文本。状态、结果更新即使迟到也不会切开下一条回复。
        if old.is_none() && update["sessionUpdate"] == "tool_call" && self.group == "assistant" {
            self.group = "";
        }
        let status = match &update["status"] {
            Value::Null => old.and_then(|v| v["status"].as_str()).unwrap_or("pending"),
            v => match v.as_str()? {
                "in_progress" => "running",
                "pending" => "pending",
                "completed" => "completed",
                "failed" => "failed",
                _ => return None,
            },
        };
        let name = update["title"]
            .as_str()
            .or_else(|| update["name"].as_str())
            .or_else(|| old.and_then(|v| v["name"].as_str()))
            .unwrap_or(call);
        if name.len() > TURN {
            return None;
        }
        let mut tool = json!({"id":id,"type":"tool","name":name,"status":status});
        // ACP 增量中 null 与省略等价，不能清空已有参数或挡住同帧的内容块。
        let field = |key: &str| update.get(key).filter(|v| !v.is_null());
        let content = field("content");
        let done = matches!(status, "completed" | "failed");
        let stream = old.and_then(|v| v["liveOutputId"].as_str());
        let open = live.is_some()
            && stream.is_none()
            && !done
            && update["kind"] == "execute"
            && update["_meta"]["codexly.dev/commandOutput"] == true;
        // 实时日志只能经详情接口或附件读取，完成通知中的原文不能混入项目事件。
        let output = if let Some(key) = stream {
            tool["liveOutputId"] = json!(key);
            if done {
                live?.0.finish(key, update["rawOutput"].as_str(), |body| {
                    self.overflow.archives.append(&id, "output", body)
                })
            } else {
                None
            }
        } else {
            None
        };
        let next = if stream.is_some() || open {
            output.as_ref()
        } else {
            field("rawOutput").or(content)
        };
        for (key, next) in [("input", field("rawInput")), ("output", next)] {
            let previous = old.and_then(|v| v.get(key));
            if let Some(value) = next {
                tool[key] = self.overflow.update(
                    &id,
                    key,
                    value,
                    previous,
                    key == "output" && stream.is_some(),
                )?;
            } else if let Some(value) = previous {
                tool[key] = value.clone();
            }
        }
        // 临时引用也计入回合预算。拒绝超限条目时立即结束刚分配的流，允许后续回收。
        let opened = live
            .filter(|_| open)
            .and_then(|(hub, project, task)| hub.open(project, task));
        if let Some(key) = &opened {
            tool["liveOutputId"] = json!(key);
        }
        if self.put(id.clone(), tool).is_none() {
            if let Some(key) = opened {
                live?.0.finish(&key, None, |_| {});
            }
            return None;
        }
        // 仅返回本次实际更新的卡片，纯状态通知不重复发布先前的差异。
        let mut files = None;
        if let Some(blocks) = content {
            let key = format!("{id}:files");
            if self.files(&key, blocks.as_array()?)? {
                files = self.entries.get(&key);
            }
        }
        Some((self.entries.get(&id)?, files))
    }

    fn files(&mut self, id: &str, blocks: &[Value]) -> Option<bool> {
        let mut changes = Map::new();
        // 仅对最终发给两端的卡片计费。原始前后全文已经由工具输出和附件策略处理。
        let previous = match self.entries.get(id) {
            Some(old) => size(old.get("changes")?)?,
            None => 0,
        };
        let retained = self.diff_bytes - previous;
        let mut remaining = (256 * 1024 - retained).saturating_sub(2);
        for block in blocks {
            let path = match block["type"].as_str()? {
                "diff" => block["path"].as_str()?,
                "content" if block["content"]["type"] == "text" => {
                    let Some(path) = block["_meta"]["codexly.dev/filePatchPath"].as_str() else {
                        continue;
                    };
                    path
                }
                // 资源和媒体已由工具输出保留，不能作为文件补丁解析或导致整个回合失败。
                "content"
                    if matches!(
                        block["content"]["type"].as_str(),
                        Some("resource" | "resource_link" | "image" | "audio")
                    ) =>
                {
                    continue;
                }
                "terminal" | "session" => continue,
                _ => return None,
            };
            if path.is_empty() || path.encode_utf16().take(4097).count() > 4096 {
                continue;
            }
            let available = match changes.get(path) {
                Some(old) => remaining + size(old)?,
                None if changes.len() >= 128 => continue,
                None => remaining.saturating_sub(usize::from(!changes.is_empty())),
            };
            let (diff, kind) = if block["type"] == "diff" {
                let old = match &block["oldText"] {
                    Value::Null => None,
                    v => Some(v.as_str()?),
                };
                (
                    patch(path, old, block["newText"].as_str()?),
                    if old.is_none() {
                        "create"
                    } else if block["_meta"]["codexly.dev/deleted"] == true {
                        "delete"
                    } else {
                        "update"
                    },
                )
            } else {
                let text = block["content"]["text"].as_str()?;
                (
                    if text.len() <= MAX_PATCH {
                        text.to_owned()
                    } else {
                        String::new()
                    },
                    "update",
                )
            };
            // 实时事件和历史回放共用同一张文件卡。统计计入帧预算，客户端无需反复扫描补丁。
            let stats = codexly_service::file_change::FileChangeStats::patch(&diff);
            let mut change = json!({"path":path,"kind":kind,"stats":stats});
            change["diff"] = Value::String(diff);
            let mut bytes = size(&change)?;
            if bytes > available {
                change["diff"] = json!("");
                change["truncated"] = json!(true);
                bytes = size(&change)?;
            }
            if bytes <= available {
                remaining = available - bytes;
                changes.insert(path.to_owned(), change);
            }
        }
        // 结束通知可能只有文本结果，不能清除先前已报告的修改。
        if changes.is_empty() {
            return Some(false);
        }
        let changes = Value::Array(changes.into_iter().map(|(_, v)| v).collect());
        self.diff_bytes = retained + size(&changes)?;
        let mut card = json!({"id":id,"type":"file_change","status":"completed"});
        card["changes"] = changes;
        self.put(id.to_owned(), card)?;
        Some(true)
    }

    pub(in crate::task::history) fn get(&self, id: &str) -> Option<&Value> {
        self.entries.get(id)
    }

    pub(in crate::task::history) fn values(&self) -> impl Iterator<Item = &Value> {
        self.entries.values()
    }

    pub(in crate::task::history) fn into_values(self) -> impl Iterator<Item = Value> {
        self.entries.into_iter().map(|(_, item)| item)
    }

    pub(super) fn finish(self) -> Vec<Value> {
        self.into_values()
            .map(|mut item| {
                // 回放成功只确认通知传输结束，缺少终态的工具不能报告成功。
                if item["type"] == "tool"
                    && matches!(item["status"].as_str(), Some("running" | "pending"))
                {
                    item["status"] = json!("failed");
                }
                item
            })
            .collect()
    }
}

const MAX_PATCH: usize = 64 * 1024;

// 双端迭代跳过相同的整行，不为每行分配索引。过大的补丁保留文件路径，不能中断后续回答。
fn patch(path: &str, old: Option<&str>, new: &str) -> String {
    let before = old.unwrap_or_default();
    if before == new {
        return String::new();
    }
    let mut left = before.split_inclusive('\n');
    let mut right = new.split_inclusive('\n');
    let mut start = 0;
    while let (Some(a), Some(b)) = (left.clone().next(), right.clone().next())
        && a == b
    {
        left.next();
        right.next();
        start += 1;
    }
    while let (Some(a), Some(b)) = (left.clone().next_back(), right.clone().next_back())
        && a == b
    {
        left.next_back();
        right.next_back();
    }
    let range = |len: usize| format!("{},{}", start + usize::from(len != 0), len);
    let from = if old.is_some() { path } else { "/dev/null" };
    let mut diff = format!(
        "--- {from}\n+++ {path}\n@@ -{} +{} @@\n",
        range(left.clone().count()),
        range(right.clone().count())
    );
    for (sign, lines) in [('-', left), ('+', right)] {
        for line in lines {
            if diff.len() + line.len() + 1 > MAX_PATCH {
                return String::new();
            }
            diff.push(sign);
            diff.push_str(line);
            if !line.ends_with('\n') {
                diff.push_str("\n\\ No newline at end of file\n");
                if diff.len() > MAX_PATCH {
                    return String::new();
                }
            }
        }
    }
    diff
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_patch_preserves_empty_ranges_and_missing_final_newline() {
        assert_eq!(
            patch("新", None, "第一行"),
            "--- /dev/null\n+++ 新\n@@ -0,0 +1,1 @@\n+第一行\n\\ No newline at end of file\n"
        );
        assert_eq!(
            patch("a", Some("a\n\nb\n"), "a\nb\n"),
            "--- a\n+++ a\n@@ -2,1 +1,0 @@\n-\n"
        );
        assert_eq!(patch("a", Some("a\n"), "a\n"), "");
    }

    #[test]
    fn history_thought_limit_keeps_unicode_and_one_notice() {
        let mut items = Items::default();
        items.message("thought", None, &"x".repeat(65523)).unwrap();
        items.message("thought", None, "🙂🙂🙂🙂").unwrap();
        items.message("thought", None, "ignored").unwrap();
        let thought = &items.finish()[0];
        assert_eq!(
            thought["summary"],
            format!("{}🙂🙂🙂\n\n[内容已达到保留上限]", "x".repeat(65523))
        );
    }

    #[test]
    fn tool_updates_preserve_null_fields_and_accept_rich_content() {
        let mut items = Items::default();
        let initial = json!({"toolCallId":"read","title":"读取","rawInput":{"path":"a"},"rawOutput":"旧结果"});
        items.tool(&initial, None).unwrap();
        let (tool, _) = items
            .tool(
                &json!({"toolCallId":"read","title":null,"rawInput":null,"rawOutput":null}),
                None,
            )
            .unwrap();
        assert_eq!(tool["input"], initial["rawInput"]);
        assert_eq!(tool["output"], "旧结果");
        assert_eq!(tool["name"], "读取");
        let blocks = json!([
            {"type":"content","content":{"type":"resource_link","name":"文档","uri":"https://example.org"}},
            {"type":"content","content":{"type":"resource","resource":{"uri":"file:///a","text":"示例"}}},
            {"type":"content","content":{"type":"image","mimeType":"image/png","data":"AA=="}},
            {"type":"content","content":{"type":"audio","mimeType":"audio/wav","data":"AA=="}},
            {"type":"diff","path":"a","newText":"新增"}
        ]);
        let (tool, files) = items.tool(&json!({"toolCallId":"read","status":"completed","rawOutput":null,"content":blocks}),None).unwrap();
        assert_eq!(tool["output"], blocks);
        assert_eq!(files.unwrap()["changes"][0]["path"], "a");
    }

    #[test]
    fn large_file_changes_preserve_small_edits_and_following_answers() {
        let mut items = Items::default();
        let lines = "不变\n".repeat(30000);
        let change = json!({"toolCallId":"edit","status":"completed","content":[
            {"type":"diff","path":"a","oldText":format!("{lines}原文\n{lines}"),"newText":format!("{lines}新文\n{lines}")},
            {"type":"diff","path":"b","newText":lines},
            {"type":"content","content":{"type":"text","text":lines},"_meta":{"codexly.dev/filePatchPath":"c"}}
        ]});
        let (_, files) = items.tool(&change, None).unwrap();
        let changes = &files.unwrap()["changes"];
        assert_eq!(
            changes[0]["diff"],
            "--- a\n+++ a\n@@ -30001,1 +30001,1 @@\n-原文\n+新文\n"
        );
        assert_eq!(changes[0]["stats"], json!({"additions":1,"removals":1}));
        assert_eq!(changes[1]["kind"], "create");
        assert_eq!(changes[1]["diff"], "");
        assert_eq!(changes[2]["diff"], "");
        items.message("assistant", None, "完成").unwrap();
        assert_eq!(items.finish().last().unwrap()["text"], "完成");
    }

    #[test]
    fn history_tool_rejects_collision_with_file_card() {
        let mut items = Items::default();
        items
            .tool(
                &json!({"toolCallId":"edit:files","status":"completed"}),
                None,
            )
            .unwrap();
        assert!(items.tool(&json!({"toolCallId":"edit","content":[{"type":"diff","path":"a","newText":"x"}]}),None).is_none());
    }
}
