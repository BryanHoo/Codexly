//! App Server 主动启动的回合可能早于 set 回执，或晚于 pause 回执。始终以原生回合 ID 归并尾部通知。
use super::*;
use turn::Stream;

impl Thread<'_> {
    pub(super) async fn goal(&self, action: &str, objective: Option<&str>) -> Result<Value> {
        let thread = &self.inbox.id;
        let mut params = json!({"threadId":thread,"origin":"user"});
        let raw = if action == "clear" {
            let response = self
                .server
                .client
                .request("thread/goal/clear", params)
                .await?;
            if response["cleared"] != true {
                return Err(FAILED);
            }
            Value::Null
        } else {
            params["status"] = json!(match action {
                "pause" => "paused",
                "resume" => "active",
                _ => return Err(FAILED),
            });
            if let Some(text) = objective {
                if text.is_empty() || text.chars().take(4001).count() > 4000 {
                    return Err(FAILED);
                }
                params["objective"] = json!(text);
            }
            self.server
                .client
                .request("thread/goal/set", params)
                .await?
                .get("goal")
                .cloned()
                .ok_or(FAILED)?
        };
        let value = {
            let mut state = self.updates.lock().map_err(|_| FAILED)?;
            state.goal.set_native(thread, &raw)?;
            state.publish_activity();
            let current = state.goal.current.borrow().clone().ok_or(FAILED)?;
            goal::confirmation(action, current).ok_or(FAILED)?
        };
        self.publish().await?;
        Ok(value)
    }

    pub(super) async fn goal_event(&self, msg: &Value) -> Result<bool> {
        if msg.get("id").is_some() || msg["params"]["threadId"] != self.inbox.id {
            return Ok(false);
        }
        let raw = match msg["method"].as_str() {
            Some("thread/goal/updated") => msg["params"]
                .get("goal")
                .filter(|v| v.is_object())
                .ok_or(FAILED)?,
            Some("thread/goal/cleared") => &Value::Null,
            _ => return Ok(false),
        };
        let changed = {
            let mut state = self.updates.lock().map_err(|_| FAILED)?;
            let changed = state.goal.set_native(&self.inbox.id, raw)?;
            state.publish_activity();
            changed
        };
        if changed {
            self.publish().await?;
        }
        Ok(true)
    }

    pub(super) async fn idle(&mut self, msg: &Value) -> Result<()> {
        let p = &msg["params"];
        let method = msg["method"].as_str().ok_or(FAILED)?;
        if self.reverted(msg)? || self.child(msg).await? {
            return Ok(());
        }
        if method == "thread/closed" {
            return Err(FAILED);
        }
        if self.goal_event(msg).await? {
            return Ok(());
        }
        if p["threadId"] != self.inbox.id {
            return self.inbox.reject(msg);
        }
        let output = {
            let mut state = self.updates.lock().map_err(|_| FAILED)?;
            if method == "turn/started" && (state.goal.active() || state.has_children) {
                self.autonomous = Some((id(&p["turn"]["id"])?.to_owned(), Stream::default()));
                state.rewind.working = true;
                state.publish_activity();
            }
            state.background.clone().ok_or(FAILED)?
        };
        let Some((turn, stream)) = &mut self.autonomous else {
            return self.inbox.reject(msg);
        };
        if self.inbox.interaction(msg, turn, &output, None).await? {
            return Ok(());
        }
        if p.get("turnId")
            .is_some_and(|v| v.is_string() && v != turn.as_str())
        {
            return Ok(());
        }
        if method == "turn/completed" && p["turn"]["id"] == turn.as_str() {
            self.autonomous = None;
            {
                let mut state = self.updates.lock().map_err(|_| FAILED)?;
                state.rewind.working = self.family.tree.has_work();
                state.publish_activity();
            }
            return output.send(PromptEvent::Flush).await.map_err(|_| FAILED);
        }
        for update in stream.updates(method, p)? {
            if update["sessionUpdate"] == "usage_update" {
                self.updates.lock().map_err(|_| FAILED)?.notify(&update);
            } else if let Some(kind) = update["sessionUpdate"].as_str()
                && kind != "user_message_chunk"
                && children::content(kind)
            {
                output
                    .send(PromptEvent::Update(update))
                    .await
                    .map_err(|_| FAILED)?;
            }
        }
        Ok(())
    }
}
