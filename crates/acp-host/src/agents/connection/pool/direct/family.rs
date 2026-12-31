//! 每个子线程独立累计增量和回合 ID。前台回合结束后，输出与待答请求仍归原任务的后台通道。
use super::*;
use subagents::{activity, announcement, metadata, parent, state};

#[derive(Default)]
pub(super) struct Family {
    pub(super) tree: children::Children,
    streams: HashMap<String, (String, turn::Stream)>,
}

impl Thread<'_> {
    async fn announce(&mut self, parent: &str, update: Value) -> Result<()> {
        let tree = &mut self.family.tree;
        let child = id(&update["sessionId"])?;
        let old = tree.get(child);
        let Some(card) = tree.route(&self.inbox.id, parent, &update) else {
            return Ok(());
        };
        if old.as_ref() == Some(&card) {
            return Ok(());
        }
        let cancelled = card["stopReason"] == "cancelled";
        let (tx, flush) = {
            let mut u = self.updates.lock().map_err(|_| FAILED)?;
            u.has_children = true;
            u.rewind.working = self.autonomous.is_some() || tree.has_work();
            u.publish_activity();
            (
                u.channel(),
                u.output.is_none()
                    && !u.rewind.working
                    && !u.goal.active()
                    && card["state"] == "idle",
            )
        };
        if let Some(tx) = tx {
            tx.send(PromptEvent::Child(card, Value::Null, cancelled))
                .await
                .map_err(|_| FAILED)?;
            if flush {
                tx.send(PromptEvent::Flush).await.map_err(|_| FAILED)?;
            }
        }
        Ok(())
    }

    pub(super) async fn child(&mut self, msg: &Value) -> Result<bool> {
        let p = &msg["params"];
        let method = msg["method"].as_str().ok_or(FAILED)?;
        if method == "thread/started" && msg.get("id").is_none() {
            let thread = &p["thread"];
            if let Some(owner) = parent(thread) {
                let mut update = announcement(id(&thread["id"])?);
                metadata(&mut update, thread);
                self.announce(owner, update).await?;
            }
            return Ok(true);
        }
        let Ok(thread) = id(&p["threadId"]) else {
            return Ok(false);
        };
        let root = thread == self.inbox.id;
        let card = self.family.tree.get(thread);
        if !root && card.is_none() {
            self.inbox.reject(msg)?;
            return Ok(true);
        }
        if matches!(method, "item/started" | "item/completed") && msg.get("id").is_none() {
            let item = &p["item"];
            for mut update in activity(item, thread) {
                let child = id(&update["sessionId"])?;
                // wait、sendInput 的接收者可以是其他分支，只有启动事件能够新增子会话。
                let old = self.family.tree.get(child);
                if old.is_none() && item["tool"] != "spawnAgent" {
                    continue;
                }
                if old.as_ref().is_some_and(|c| c["title"].is_string()) {
                    update.as_object_mut().unwrap().shift_remove("title");
                }
                // 启动回执可能晚于子线程完成，不能用过时的 running 重新锁住会话。
                if item["tool"] == "spawnAgent"
                    && old.is_some_and(|c| c["state"] == "idle")
                    && update["state"]["state"] == "running"
                {
                    update.as_object_mut().unwrap().shift_remove("state");
                }
                self.announce(thread, update).await?;
            }
        }
        let Some(card) = card else { return Ok(false) };
        let owner = id(&card["parentSessionId"])?;
        if msg.get("id").is_none()
            && matches!(method, "turn/started" | "turn/completed" | "thread/closed")
        {
            let mut update = announcement(thread);
            let streams = &mut self.family.streams;
            if method == "turn/started" {
                let key = id(&p["turn"]["id"])?;
                streams.insert(thread.to_owned(), (key.into(), turn::Stream::default()));
                update["state"] = state("running");
            } else {
                if method == "turn/completed"
                    && streams
                        .get(thread)
                        .is_none_or(|(key, _)| p["turn"]["id"] != *key)
                {
                    return Ok(true);
                }
                streams.remove(thread);
                if method == "thread/closed" && card["state"] == "idle" {
                    return Ok(true);
                }
                update["state"] = state(p["turn"]["status"].as_str().unwrap_or("shutdown"));
            }
            self.announce(owner, update).await?;
            return Ok(true);
        }
        let output = self
            .updates
            .lock()
            .map_err(|_| FAILED)?
            .channel()
            .ok_or(FAILED)?;
        let active = self.family.streams.get_mut(thread);
        let turn = active.as_ref().map_or("", |(key, _)| key.as_str());
        if (active.is_some() || method == "serverRequest/resolved")
            && self
                .inbox
                .interaction(msg, turn, &output, Some(card.clone()))
                .await?
        {
            return Ok(true);
        }
        let Some((key, stream)) = active else {
            self.inbox.reject(msg)?;
            return Ok(true);
        };
        if p.get("turnId")
            .is_some_and(|v| v.is_string() && v != key.as_str())
        {
            return Ok(true);
        }
        for update in stream.updates(method, p)? {
            if update["sessionUpdate"]
                .as_str()
                .is_some_and(children::content)
            {
                output
                    .send(PromptEvent::Child(card.clone(), update, false))
                    .await
                    .map_err(|_| FAILED)?;
            }
        }
        Ok(true)
    }
}
