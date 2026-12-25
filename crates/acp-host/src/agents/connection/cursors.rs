use super::*;

// 分支仅在 load 窗口内记录游标，回退使用原连接的独立游标表。只保留锚点身份。
pub(super) type Window = std::sync::Arc<std::sync::Mutex<Option<Cursors>>>;

#[derive(Default)]
pub(super) struct Cursors {
    entries: HashMap<String, (Anchor, bool)>,
    order: std::collections::VecDeque<String>,
    reply: String,
    full: bool,
    adjacent: bool,
    following: Option<String>,
}

enum Anchor {
    AfterReply(String),
    BeforeUser(String),
    Other,
}

fn identifier(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 1024)
}

impl Cursors {
    pub(super) fn new(reply: &str, full: bool) -> Self {
        Self {
            reply: reply.to_owned(),
            full,
            ..Self::default()
        }
    }

    pub(super) fn notify(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("cursor_update") => self.cursor(update, "fork"),
            Some("agent_message_chunk") => {
                self.adjacent = self.full && update["messageId"] == self.reply;
            }
            Some("user_message_chunk") if self.adjacent => {
                self.following = identifier(&update["messageId"]).map(str::to_owned);
                self.adjacent = false;
            }
            Some(
                "usage_update"
                | "plan"
                | "plan_update"
                | "plan_removed"
                | "available_commands_update"
                | "config_option_update"
                | "session_info_update"
                | "current_mode_update",
            ) => {}
            // 不能越过工具、推理段或未知内容借用下一轮的 before 游标。
            _ => self.adjacent = false,
        }
    }

    fn cursor(&mut self, update: &Value, capability: &str) {
        let Some(id) = identifier(&update["cursorId"]) else {
            return;
        };
        let allowed = update["capabilities"][capability].is_object();
        if let Some((_, enabled)) = self.entries.get_mut(id) {
            // 锚点不可变。显式更新能力时，缺少相应字段表示撤销。
            if update.get("capabilities").is_some() {
                *enabled = allowed;
            }
            return;
        }
        let anchor = &update["anchor"];
        if !anchor.is_object() {
            return;
        }
        let point = match (
            anchor["type"].as_str(),
            anchor["position"].as_str(),
            identifier(&anchor["messageId"]),
        ) {
            (Some("agent_message"), Some("after"), Some(id)) => Anchor::AfterReply(id.to_owned()),
            (Some("user_message"), Some("before"), Some(id)) => Anchor::BeforeUser(id.to_owned()),
            _ => Anchor::Other,
        };
        // 常驻连接跨回合运行，淘汰最早的游标，避免长会话永久失去新回退点。
        if self.order.len() >= 4096
            && let Some(old) = self.order.pop_front()
        {
            self.entries.remove(&old);
        }
        self.order.push_back(id.to_owned());
        self.entries.insert(id.to_owned(), (point, allowed));
    }

    pub(super) fn select(self) -> Option<String> {
        let mut before = None;
        for (id, (anchor, allowed)) in self.entries {
            if !allowed {
                continue;
            }
            match anchor {
                Anchor::AfterReply(reply) if reply == self.reply => return Some(id),
                Anchor::BeforeUser(user) if self.following.as_ref() == Some(&user) => {
                    before = Some(id)
                }
                _ => {}
            }
        }
        before
    }
}

pub(in crate::agents) struct Point {
    pub user: Option<String>,
    pub after: Option<String>,
}

#[derive(Default)]
pub(in crate::agents) struct Rewind {
    pub load: bool,
    pub air: bool,
    pub working: bool,
    cursors: Cursors,
    pending: Option<String>,
    confirmed: Option<bool>,
    stale: bool,
}

impl Rewind {
    // load 回放只重建当前连接的游标。历史回退撤销旧锚点，不能触发实时裁剪或令新游标失效。
    pub(super) fn replay(&mut self, u: &Value) {
        match u["sessionUpdate"].as_str() {
            Some("cursor_update") => self.cursors.cursor(u, "rewind"),
            Some("session_rewound") => self.cursors = Cursors::default(),
            _ => (),
        }
    }

    pub(super) fn notify(&mut self, u: &Value) -> Option<Value> {
        if u["sessionUpdate"] == "cursor_update" {
            self.cursors.cursor(u, "rewind");
            return None;
        }
        let entries = std::mem::take(&mut self.cursors).entries;
        if let Some(id) = &self.pending {
            self.confirmed = Some(self.confirmed.is_none() && u["cursorId"] == *id);
            return None;
        }
        self.stale = true;
        // 主动回退只能用本连接已见的不可变锚点校准。未知游标仅要求重放，不授权裁剪。
        Some(
            match identifier(&u["cursorId"]).and_then(|id| entries.get(id)) {
                Some((Anchor::BeforeUser(user), _)) => json!({"before":user}),
                Some((Anchor::AfterReply(reply), _)) => json!({"after":reply}),
                _ => Value::Null,
            },
        )
    }

    fn point(&self, p: &Point) -> Option<&str> {
        if !self.load || self.working || self.stale {
            return None;
        }
        let mut after = None;
        for (id, (anchor, allowed)) in &self.cursors.entries {
            if !allowed {
                continue;
            }
            match anchor {
                Anchor::BeforeUser(user) if p.user.as_ref() == Some(user) => return Some(id),
                Anchor::AfterReply(reply) if p.after.as_ref() == Some(reply) => {
                    after = Some(id.as_str())
                }
                _ => (),
            }
        }
        after
    }
}

// Ok(false) 表示确定未回退，Err 表示不能排除已执行。只有前者可以撤销待重放标记。
pub(in crate::agents) async fn rewind(
    cx: &ConnectionTo<Agent>,
    id: &agent_client_protocol::v1::schema::SessionId,
    updates: &live::SharedUpdates,
    point: Point,
) -> Result<bool> {
    use agent_client_protocol::{ErrorCode, v1::schema::RewindSessionRequest};
    let cursor = {
        let mut state = updates.lock().map_err(|_| FAILED)?;
        if state.goal.active() {
            return Ok(false);
        }
        let r = &mut state.rewind;
        let Some(cursor) = r.point(&point).map(str::to_owned) else {
            return Ok(false);
        };
        r.pending = Some(cursor.clone());
        r.confirmed = None;
        cursor
    };
    let request = RewindSessionRequest::new(id.clone(), cursor.clone());
    let result = timeout(
        Duration::from_secs(15),
        cx.send_request(request).block_task(),
    )
    .await;
    {
        let mut state = updates.lock().map_err(|_| FAILED)?;
        let active = state.goal.active();
        let r = &mut state.rewind;
        r.pending = None;
        match (result, r.confirmed) {
            (Ok(Ok(_)), Some(true)) => return Ok(true),
            (Ok(Err(e)), None) if e.code == ErrorCode::INVALID_PARAMS => return Ok(false),
            (Ok(Err(e)), None) if e.code == ErrorCode::METHOD_NOT_FOUND => {
                // 明确不支持标准方法才回退到 AIR。等待过程中被撤销的游标不能再次使用。
                if active || !r.air || r.point(&point) != Some(cursor.as_str()) {
                    return Ok(false);
                }
            }
            _ => return Err(FAILED),
        }
    }
    let req = UntypedMessage::new("_session/rewind", json!({"sessionId":id,"cursorId":cursor}))
        .map_err(|_| FAILED)?;
    let result = timeout(Duration::from_secs(15), cx.send_request(req).block_task())
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    let rewound = result["rewound"].as_bool().ok_or(FAILED)?;
    if rewound {
        updates.lock().map_err(|_| FAILED)?.rewind.cursors = Cursors::default();
    }
    Ok(rewound)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_rewind_long_connection_keeps_recent_immutable_anchors() {
        let mut r = Rewind {
            load: true,
            ..Default::default()
        };
        for id in 0..=4096 {
            r.notify(&json!({"sessionUpdate":"cursor_update","cursorId":id.to_string(),"anchor":{"type":"user_message","position":"before","messageId":id.to_string()},"capabilities":{"rewind":{}}}));
        }
        let point = |id: &str| Point {
            user: Some(id.into()),
            after: None,
        };
        assert_eq!(r.point(&point("0")), None);
        r.notify(&json!({"sessionUpdate":"cursor_update","cursorId":"4096","anchor":{"type":"user_message","position":"before","messageId":"0"}}));
        assert_eq!(r.point(&point("4096")), Some("4096"));
        r.working = true;
        assert_eq!(r.point(&point("4096")), None);
    }
}
