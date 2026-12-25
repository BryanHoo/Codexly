use super::*;

impl Items {
    pub(in crate::task::history) fn content(
        &mut self,
        card: Option<&Value>,
        u: &Value,
        file: Option<Value>,
        live: Option<(&output::Outputs, &str, &str)>,
        mut emit: impl FnMut(&str, &Value, Option<&str>) -> Option<()>,
    ) -> Option<()> {
        let Some(card) = card else {
            return self.apply(u, file, live, emit);
        };
        let prefix = card["id"].as_str()?;
        if self.entries.get(prefix) != Some(card) {
            self.put(prefix.to_owned(), card.clone())?;
            emit("item.started", card, None)?;
        }
        if u.is_null() {
            return Some(());
        }
        // 子会话与根共享回合大小和附件预算，但匿名分段、消息和工具 ID 必须独立。
        let root = (self.group, self.index);
        (self.group, self.index) = self.groups.get(prefix).copied().unwrap_or_default();
        self.scope = prefix.to_owned();
        let result = self.apply(u, file, live, emit);
        self.groups
            .insert(std::mem::take(&mut self.scope), (self.group, self.index));
        (self.group, self.index) = root;
        result
    }

    fn apply(
        &mut self,
        u: &Value,
        file: Option<Value>,
        live: Option<(&output::Outputs, &str, &str)>,
        mut emit: impl FnMut(&str, &Value, Option<&str>) -> Option<()>,
    ) -> Option<()> {
        let kind = match u["sessionUpdate"].as_str()? {
            "plan" | "plan_update" | "plan_removed" => return self.child_plan(u, emit),
            "compaction_update"
            | "compaction_summary_chunk"
            | "session_message"
            | "session_message_chunk" => return self.notice(u, emit),
            "tool_call" | "tool_call_update" => {
                if u["sessionUpdate"] == "tool_call_update"
                    && let Some(delta) = u["_meta"].get("codexly.dev/commandOutputDelta")
                {
                    if let Some((hub, _, _)) = live {
                        self.delta(hub, u, delta);
                    }
                    return Some(());
                }
                let (tool, files) = self.tool(u, live)?;
                let done = matches!(tool["status"].as_str(), Some("completed" | "failed"));
                emit(
                    if done {
                        "item.completed"
                    } else {
                        "item.started"
                    },
                    tool,
                    None,
                )?;
                if let Some(files) = files {
                    emit("item.completed", files, None)?;
                }
                return Some(());
            }
            "agent_message_chunk" => "assistant",
            "agent_thought_chunk" => "thought",
            "user_message_chunk" => "user",
            // 未协商的扩展通知不应使其后的正文失效。
            _ => return Some(()),
        };
        if let Some(file) = file {
            let id = u["messageId"].as_str();
            self.attach(kind, id, file)?;
            let key = self.message_key(kind, id)?;
            return emit("item.started", self.entries.get(&key)?, None);
        }
        if u["content"]["type"] != "text" {
            return None;
        }
        let (key, initial, delta) = self.stream(
            kind,
            u["messageId"].as_str(),
            u["content"]["text"].as_str()?,
        )?;
        if let Some(item) = initial {
            emit("item.started", &item, None)?;
        }
        if delta.is_empty() {
            return Some(());
        }
        emit(
            if kind == "thought" {
                "reasoning.delta"
            } else {
                "message.delta"
            },
            &json!({"id":key}),
            Some(delta),
        )
    }

    fn child_plan(
        &mut self,
        u: &Value,
        mut emit: impl FnMut(&str, &Value, Option<&str>) -> Option<()>,
    ) -> Option<()> {
        let source = if u["sessionUpdate"] == "plan_update" {
            &u["plan"]
        } else {
            u
        };
        let mut id = format!("{}acp:plan", self.scope);
        if u["sessionUpdate"] != "plan" {
            id.push(':');
            id.push_str(
                source["planId"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 1024)?,
            );
        }
        if u["sessionUpdate"] == "plan_removed" {
            if let Some(old) = self.entries.shift_remove(&id) {
                self.bytes -= size(&old)?;
                emit(
                    "item.completed",
                    &json!({"id":id,"type":"plan","text":""}),
                    None,
                )?;
            }
            return Some(());
        }
        let plan = turn::project_plan(source)?;
        let text = if let Some(text) = plan["explanation"].as_str() {
            text.to_owned()
        } else {
            let mut lines = Vec::new();
            for step in plan["steps"].as_array()? {
                let mark = match step["status"].as_str()? {
                    "completed" => "✓",
                    "in_progress" => "◐",
                    _ => "○",
                };
                lines.push(format!("{mark} {}", step["text"].as_str()?));
            }
            lines.join("\n")
        };
        self.put(
            id.clone(),
            json!({"id":id,"type":"plan","text":overflow::prefix(&text,16384)}),
        )?;
        emit("item.started", &self.entries[&id], None)
    }
}
