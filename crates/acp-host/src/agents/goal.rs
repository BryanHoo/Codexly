use super::*;
use agent_client_protocol::{
    Agent, UntypedMessage,
    v1::{ConnectionTo, schema::SessionId},
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::{oneshot, watch};

const METHOD: &str = "_session/goal";
const ACTIONS: [&str; 3] = ["pause", "resume", "clear"];

#[derive(Default)]
pub(super) struct Goal {
    pub ready: bool,
    actions: Vec<&'static str>,
    pub current: watch::Sender<Option<Value>>,
    resuming: Arc<AtomicBool>,
}

fn project(raw: &Value, seconds: bool) -> Option<Value> {
    if raw.is_null() {
        return Some(Value::Null);
    }
    let objective = raw["objective"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().take(4001).count() <= 4000)?;
    let status = match raw["status"].as_str()? {
        "limited" | "usageLimited" => "usage_limited",
        "budgetLimited" => "budget_limited",
        s @ ("active" | "paused" | "blocked" | "usage_limited" | "budget_limited" | "complete") => {
            s
        }
        _ => return None,
    };
    // AIR 时间单位为毫秒，预算为 null 表示无上限，不能根据开销猜测限制原因。
    let time = |v: &Value| {
        Some(format!(
            "{:.3}",
            if seconds {
                jiff::Timestamp::from_second(v.as_i64()?).ok()?
            } else {
                jiff::Timestamp::from_millisecond(v.as_i64()?).ok()?
            }
        ))
    };
    let count = |v: &Value| v.as_u64().filter(|n| *n <= 9_007_199_254_740_991);
    let budget = match raw.get("tokenBudget")? {
        Value::Null => None,
        v => Some(count(v)?),
    };
    Some(
        json!({"objective":objective,"status":status,"createdAt":time(&raw["createdAt"])?,"updatedAt":time(&raw["updatedAt"])?,
        "tokensUsed":count(&raw["tokensUsed"])?,"timeUsedSeconds":count(&raw["timeUsedSeconds"])?,"tokenBudget":budget}),
    )
}

impl Goal {
    pub(super) fn set_native(&mut self, thread: &str, raw: &Value) -> Result<bool> {
        // App Server 的时间戳为 Unix 秒，现有任务快照为 ISO 8601，旧协议输入为毫秒。
        if !raw.is_null() && raw["threadId"] != thread {
            return Err(FAILED);
        }
        let value = project(raw, true).ok_or(FAILED)?;
        self.actions = ACTIONS.to_vec();
        Ok(self.current.send_if_modified(|current| {
            if current.as_ref() == Some(&value) {
                return false;
            }
            *current = Some(value);
            true
        }))
    }

    pub fn negotiate(&mut self, jetbrains: &Value) {
        let cap = &jetbrains["air"]["goal"];
        if cap["version"] == 1
            && cap["controlMethod"] == METHOD
            && let Some(actions) = cap["actions"].as_array()
        {
            self.actions = ACTIONS
                .into_iter()
                .filter(|a| actions.iter().any(|v| v == a))
                .collect();
        }
    }
    pub fn active(&self) -> bool {
        self.ready
            && !self.actions.is_empty()
            && self
                .current
                .borrow()
                .as_ref()
                .is_some_and(|goal| goal["status"] == "active")
    }

    pub fn notify(&self, update: &Value) -> bool {
        if !self.actions.is_empty()
            && let Some(raw) = update["_meta"]["jetbrains"]["air"].get("goal")
            && let Some(goal) = project(raw, false)
        {
            self.current.send_replace(Some(goal));
            return true;
        }
        false
    }
    pub fn snapshot(&self, state: &mut Value) {
        if let Some(goal) = self.current.borrow().as_ref() {
            state["goal"] = goal.clone();
            state["goalActions"] = json!(self.actions);
        }
    }

    pub fn control(
        &self,
        cx: &ConnectionTo<Agent>,
        id: &SessionId,
        action: String,
        reply: oneshot::Sender<Result<Value>>,
    ) {
        let mut updates = self.current.subscribe();
        let resume = action == "resume";
        if reply.is_closed()
            || !self.actions.contains(&action.as_str())
            || updates.borrow().is_none()
        {
            let _ = reply.send(Err(FAILED));
            return;
        }
        let Ok(request) = UntypedMessage::new(METHOD, json!({"sessionId":id,"action":action}))
        else {
            return;
        };
        let resuming = self.resuming.clone();
        if resume && resuming.swap(true, Ordering::AcqRel) {
            let _ = reply.send(Err(FAILED));
            return;
        }
        // 恢复请求可能一直等到自主回合结束。先用本次请求之后的 active 公告释放按钮，
        // 保留原 RPC 到回执抵达，以便在同一连接继续暂停或清除。
        let pending = cx.send_request(request).block_task();
        let spawned = cx.spawn(async move {
            tokio::pin!(pending);
            let timeout = tokio::time::sleep(std::time::Duration::from_secs(30));
            tokio::pin!(timeout);
            let (confirmed, early) = loop {
                tokio::select! {
                    _ = &mut timeout => break (None,false),
                    result = &mut pending => {
                        // 空 RPC 回执不代表目标已改变。只接受本次请求后收到且与操作匹配的状态。
                        if result.is_err() || !updates.has_changed().unwrap_or(false) {
                            break (None,false)
                        }
                        let goal = updates.borrow().clone();
                        break (goal.and_then(|g|confirmation(&action,g)), false)
                    }
                    changed = updates.changed(), if resume => {
                        if changed.is_err(){break (None,false)}
                        let goal = updates.borrow_and_update().clone();
                        if let Some(value) = goal.and_then(|g|confirmation(&action,g)) {
                            break (Some(value),true)
                        }
                    }
                }
            };
            let _ = reply.send(confirmed.ok_or(FAILED));
            if early {
                let _ = pending.await;
            }
            if resume {
                resuming.store(false, Ordering::Release);
            }
            Ok(())
        });
        if spawned.is_err() && resume {
            self.resuming.store(false, Ordering::Release);
        }
    }
}

pub(super) fn confirmation(action: &str, goal: Value) -> Option<Value> {
    match action {
        "clear" if goal.is_null() => Some(json!({"cleared":true})),
        "pause" if goal["status"] == "paused" => Some(json!({"goal":goal})),
        "resume" if goal["status"] == "active" => Some(json!({"goal":goal})),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_goal_rejects_malformed_snapshots_and_unconfirmed_actions() {
        let raw = json!({"objective":"目标","status":"paused","tokenBudget":10,"tokensUsed":3,"timeUsedSeconds":2,"createdAt":0,"updatedAt":1});
        let goal = project(&raw, false).unwrap();
        assert!(confirmation("resume", goal.clone()).is_none());
        assert!(confirmation("clear", goal).is_none());
        for (field, value) in [
            ("tokenBudget", json!(-1)),
            ("tokensUsed", json!(9007199254740992u64)),
            ("createdAt", json!(1.5)),
            ("updatedAt", json!(i64::MAX)),
            ("timeUsedSeconds", json!(null)),
            ("objective", json!("字".repeat(4001))),
        ] {
            let mut invalid = raw.clone();
            invalid[field] = value;
            assert!(project(&invalid, false).is_none(), "{field}");
        }
        let mut state = Goal::default();
        state.negotiate(&json!({"air":{"goal":{"version":1,"controlMethod":METHOD,"actions":["pause","extra"]}}}));
        assert_eq!(state.actions, ["pause"]);
    }
}
