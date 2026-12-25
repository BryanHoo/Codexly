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
        let suffix = id
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{prefix}-{}", self.index));
        let key = format!("{}acp:message:{kind}:{suffix}", self.scope);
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
        let field = if kind == "thought" { "summary" } else { "text" };
        let initial = (self.entries.len() != count).then(|| self.entries[&key].clone());
        let start = self.entries[&key][field].as_str()?.len();
        self.message(kind, id, text)?;
        let delta = self.entries[&key][field].as_str()?.get(start..)?;
        Some((key, initial, delta))
    }

    pub(super) fn message(
        &mut self,
        kind: &'static str,
        id: Option<&str>,
        text: &str,
    ) -> Option<()> {
        let key = self.message_key(kind, id)?;
        let thought = kind == "thought";
        // 与 TS 一样按 JSON 转义后的 UTF-8 字节限制公开摘要，跨过上限时只追加一次提示。
        let mut omitted = false;
        let mut text = text;
        if thought {
            const LIMIT: usize = 64 * 1024;
            if self.thought_bytes > LIMIT {
                return Some(());
            }
            let remaining = LIMIT - self.thought_bytes;
            let bytes = serde_json::to_vec(text).ok()?.len() - 2;
            self.thought_bytes += bytes;
            if bytes > remaining {
                let mut units = if remaining > 6 { remaining / 6 } else { 0 };
                let end = text
                    .char_indices()
                    .find_map(|(i, ch)| {
                        if ch.len_utf16() > units {
                            return Some(i);
                        }
                        units -= ch.len_utf16();
                        None
                    })
                    .unwrap_or(text.len());
                text = &text[..end];
                omitted = true;
            }
        }
        if kind == "assistant" {
            text = self.overflow.answer(&key, text)?;
        }
        self.bytes += text.len();
        if self.bytes > TURN {
            return None;
        }
        let field = if thought { "summary" } else { "text" };
        let Value::String(body) = self.entries.get_mut(&key)?.get_mut(field)? else {
            return None;
        };
        body.push_str(text);
        if omitted {
            body.push_str("\n\n[内容已达到保留上限]");
        }
        Some(())
    }

    pub(in crate::task::history) fn delta(
        &self,
        outputs: &output::Outputs,
        update: &Value,
        delta: &Value,
    ) {
        if let Some(call) = update["toolCallId"].as_str().filter(|s| s.len() <= 1024)
            && let Some(tool) = self.entries.get(&format!("{}acp:tool:{call}", self.scope))
            && let Some(id) = tool["liveOutputId"].as_str()
            && let Some(text) = delta.as_str()
        {
            outputs.append(id, text);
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
            .or_else(|| {
                old.filter(|_| update.get("title").is_none())
                    .and_then(|v| v["name"].as_str())
            })
            .unwrap_or(call);
        if name.len() > TURN {
            return None;
        }
        let mut tool = json!({"id":id,"type":"tool","name":name,"status":status});
        let content = update.get("content");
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
                live?.0.finish(key, update["rawOutput"].as_str())
            } else {
                None
            }
        } else {
            None
        };
        let next = if stream.is_some() || open {
            output.as_ref()
        } else {
            update.get("rawOutput").or(content)
        };
        for (key, next) in [("input", update.get("rawInput")), ("output", next)] {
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
                live?.0.finish(&key, None);
            }
            return None;
        }
        // 仅返回本次实际更新的卡片，纯状态通知不重复发布先前的差异。
        let mut files = None;
        if let Some(blocks) = content.filter(|v| !v.is_null()) {
            let key = format!("{id}:files");
            if self.files(&key, blocks.as_array()?)? {
                files = self.entries.get(&key);
            }
        }
        Some((self.entries.get(&id)?, files))
    }

    fn files(&mut self, id: &str, blocks: &[Value]) -> Option<bool> {
        let mut changes = Map::new();
        let mut remaining = 256 * 1024_usize;
        for block in blocks {
            // 只为需要生成差异卡片的块保留解析预算。普通工具文本由附件策略限流。
            if block["type"] == "diff" || block["_meta"].get("codexly.dev/filePatchPath").is_some()
            {
                remaining = remaining.checked_sub(size(block)?)?;
            }
            let (path, diff, kind) = match block["type"].as_str()? {
                "diff" => {
                    let path = block["path"].as_str()?;
                    let old = match &block["oldText"] {
                        Value::Null => None,
                        v => Some(v.as_str()?),
                    };
                    (
                        path,
                        patch(path, old, block["newText"].as_str()?),
                        if old.is_none() { "create" } else { "update" },
                    )
                }
                "content" if block["content"]["type"] == "text" => {
                    let Some(path) = block["_meta"]["codexly.dev/filePatchPath"].as_str() else {
                        continue;
                    };
                    (
                        path,
                        block["content"]["text"].as_str()?.to_owned(),
                        "update",
                    )
                }
                "terminal" | "session" => continue,
                _ => return None,
            };
            if path.is_empty() || path.encode_utf16().count() > 4096 || diff.len() > 64 * 1024 {
                return None;
            }
            changes.insert(
                path.to_owned(),
                json!({"path":path,"diff":diff,"kind":kind}),
            );
            if changes.len() > 128 {
                return None;
            }
        }
        // 结束通知可能只有文本结果，不能清除先前已报告的修改。
        if changes.is_empty() {
            return Some(false);
        }
        let changes = Value::Array(changes.into_iter().map(|(_, v)| v).collect());
        if let Some(old) = self.entries.get(id) {
            // 原生工具 ID 可能恰好以 :files 结尾。先确认确有旧卡片，避免误扣其他条目的预算。
            self.diff_bytes -= size(old.get("changes")?)?;
        }
        self.diff_bytes += size(&changes)?;
        if self.diff_bytes > 256 * 1024 {
            return None;
        }
        self.put(
            id.to_owned(),
            json!({"id":id,"type":"file_change","changes":changes,"status":"completed"}),
        )?;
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

// ACP diff 传输整份前后正文。只保留变化行，末行换行符也参与比较。
fn patch(path: &str, old: Option<&str>, new: &str) -> String {
    let before = old.unwrap_or_default();
    if before == new {
        return String::new();
    }
    let mut left: Vec<_> = before.split_inclusive('\n').collect();
    let mut right: Vec<_> = new.split_inclusive('\n').collect();
    let start = left.iter().zip(&right).take_while(|(a, b)| a == b).count();
    while left.len() > start && right.len() > start && left.last() == right.last() {
        left.pop();
        right.pop();
    }
    let range = |len: usize| format!("{},{}", start + usize::from(len > start), len - start);
    let from = if old.is_some() { path } else { "/dev/null" };
    let mut diff = format!(
        "--- {from}\n+++ {path}\n@@ -{} +{} @@\n",
        range(left.len()),
        range(right.len())
    );
    for (sign, lines) in [('-', left), ('+', right)] {
        for line in &lines[start..] {
            diff.push(sign);
            diff.push_str(line);
            if !line.ends_with('\n') {
                diff.push_str("\n\\ No newline at end of file\n");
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
            format!("{}🙂\n\n[内容已达到保留上限]", "x".repeat(65523))
        );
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
