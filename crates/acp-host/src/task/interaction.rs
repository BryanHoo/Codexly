use super::*;
use crate::agents::{ChatQuestion, Interaction};
use std::{cell::RefCell, collections::HashSet};
use uuid::Uuid;

type Reply = Box<dyn crate::agents::InteractionReply>;
pub(super) const EXPIRED: &str = "PENDING_REQUEST_EXPIRED";

struct Pending {
    view: Value,
    reply: Reply,
    form: Option<ChatQuestion>,
}

// 先同步撤销整批审批、移除对应句柄，再按输出余量通知客户端。
// 慢读端不能延长审批的有效期，也不能让 pending 的借用跨过等待点。
#[derive(Default)]
pub(super) struct Expired(Vec<(String, Value)>);

impl Expired {
    pub async fn publish(self, host: &Host) {
        for (provider, view) in self.0 {
            host.wait_reply().await;
            host.pending_event(&provider, "pending_request.expired", &view);
        }
    }
}

fn cancel(reply: Reply, form: bool) {
    let _ = reply.respond(if form {
        json!({"action":"cancel"})
    } else {
        json!({"outcome":{"outcome":"cancelled"}})
    });
}

pub(super) struct Active {
    pub project: String,
    pub task: String,
    pub provider: String,
    pub interrupt: CancellationToken,
    pub sent: CancellationToken,
    pub finished: CancellationToken,
    pub projection: RefCell<history::turn::Projection>,
    pending: RefCell<Vec<Pending>>,
    opened: crate::agents::OpenUrls,
}

impl Host {
    pub(crate) fn pending_event(&self, provider: &str, kind: &str, request: &Value) -> Option<()> {
        self.send(
            json!({"projectId":request["projectId"],"event":{"provider":provider,"type":kind,"taskId":request["taskId"],
            "turnId":request["turnId"],"itemId":request["itemId"],"payload":{"request":request}}}),
        )
        .ok()
    }
}

impl Active {
    pub fn new(project: &str, task: &str, provider: &str, opened: crate::agents::OpenUrls) -> Self {
        Self {
            project: project.into(),
            task: task.into(),
            provider: provider.into(),
            interrupt: CancellationToken::new(),
            sent: CancellationToken::new(),
            finished: CancellationToken::new(),
            projection: Default::default(),
            pending: RefCell::default(),
            opened,
        }
    }

    pub fn waiting(&self) -> bool {
        !self.pending.borrow().is_empty()
    }

    pub fn pending(&self) -> Value {
        Value::Array(
            self.pending
                .borrow()
                .iter()
                .filter(|q| !q.reply.cancelled())
                .map(|q| q.view.clone())
                .collect(),
        )
    }

    fn build(&self, turn: &str, p: &Value) -> Option<Value> {
        let tool = &p["toolCall"];
        let call = tool["toolCallId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)?;
        let options = p["options"].as_array()?;
        if options.len() > 128 || serde_json::to_vec(p).ok()?.len() > 256 * 1024 {
            return None;
        }
        let mut ids = HashSet::new();
        let mut projected = Vec::new();
        let mut allow = false;
        for o in options {
            let id = o["optionId"].as_str()?;
            let kind = o["kind"].as_str()?;
            if id.is_empty()
                || !ids.insert(id)
                || !matches!(
                    kind,
                    "allow_once" | "allow_always" | "reject_once" | "reject_always"
                )
            {
                return None;
            }
            allow |= kind == "allow_once";
            projected.push(json!({"optionId":id,"kind":kind,"name":o["name"].as_str()?}));
        }
        let name = tool["title"]
            .as_str()
            .or_else(|| tool["name"].as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("ACP 工具");
        Some(
            json!({"requestId":Uuid::new_v4().to_string(),"projectId":self.project,"taskId":self.task,"turnId":turn,
            "itemId":format!("acp:tool:{call}"),"status":"pending","type":"tool_approval",
            "createdAt":jiff::Timestamp::now().to_string(),"expiresAt":null,"reason":null,
            "toolName":name,"input":tool["rawInput"],"acpOptions":projected,
            "availableDecisions":if allow{json!(["allow","deny"])}else{json!(["deny"])}}),
        )
    }

    pub fn ask(
        &self,
        events: &history::turn::Events<'_>,
        mut p: Value,
        child: Option<&Value>,
        kind: Interaction,
        reply: Reply,
    ) {
        let host = events.host;
        let turn = &events.id;
        let mut pending = self.pending.borrow_mut();
        if (self.interrupt.is_cancelled() && child.is_none())
            || reply.cancelled()
            || pending.len() >= 64
        {
            return cancel(reply, !matches!(kind, Interaction::Tool(_)));
        }
        let (mut view, form) = match kind {
            Interaction::Codex(original) => {
                // 关联身份始终由宿主分配。原始请求中仅保留回填授权范围需要的字段，禁止前端替换路径。
                p["requestId"] = json!(Uuid::new_v4().to_string());
                p["projectId"] = json!(self.project);
                p["taskId"] = json!(self.task);
                p["turnId"] = json!(turn);
                p["status"] = json!("pending");
                p["createdAt"] = json!(jiff::Timestamp::now().to_string());
                p["expiresAt"] = Value::Null;
                (p.take(), Some(ChatQuestion::Codex(original)))
            }
            Interaction::Form(name) => {
                let Some((view, form)) =
                    ChatQuestion::build(&self.project, &self.task, turn, &name, &p)
                else {
                    reply.invalid();
                    return;
                };
                if let ChatQuestion::Url(id) = &form
                    && (pending
                        .iter()
                        .any(|q| matches!(&q.form,Some(ChatQuestion::Url(key)) if key==id))
                        || !self
                            .opened
                            .lock()
                            .is_ok_and(|urls| urls.iter().all(|(key, _)| key != id)))
                {
                    reply.invalid();
                    return;
                }
                (view, Some(form))
            }
            Interaction::Tool(auto_approve) => {
                let Some(view) = self.build(turn, &p) else {
                    return cancel(reply, false);
                };
                // 仅使用已校验且 ID 唯一的一次性选项。绝不将免审批推断为持久授权或表单确认。
                if auto_approve
                    && self.provider == "acp-antigravity-acp"
                    && !self.interrupt.is_cancelled()
                {
                    if let Some(outcome) =
                        decision(&view["acpOptions"], &json!({"decision":"allow"}))
                    {
                        let _ = reply.respond(json!({"outcome":outcome}));
                    } else {
                        cancel(reply, false);
                    }
                    return;
                }
                (view, None)
            }
        };
        if let Some(card) = child {
            let mut identity = json!({"sessionId":card["sessionId"]});
            if let Some(title) = card.get("title") {
                identity["title"] = title.clone();
            }
            view["acpSubagent"] = identity;
            if matches!(form, None | Some(ChatQuestion::Codex(_))) || p.get("toolCallId").is_some()
            {
                let (Some(prefix), Value::String(id)) = (card["id"].as_str(), &mut view["itemId"])
                else {
                    return cancel(reply, form.is_some());
                };
                id.insert_str(0, prefix);
            }
            if form.is_none()
                && events
                    .approval(
                        &mut self.projection.borrow_mut(),
                        card,
                        &p["toolCall"],
                        &mut view,
                    )
                    .is_none()
            {
                return cancel(reply, false);
            }
        }
        if host
            .pending_event(&self.provider, "pending_request.created", &view)
            .is_some()
        {
            pending.push(Pending { view, reply, form });
        } else {
            cancel(reply, form.is_some());
        }
    }

    pub fn expire(&self, expired: &mut Expired, matches: impl Fn(&Value) -> bool) {
        let mut pending = self.pending.borrow_mut();
        let mut i = 0;
        while i < pending.len() {
            if !matches(&pending[i].view) && !pending[i].reply.cancelled() {
                i += 1;
                continue;
            }
            let Pending {
                mut view,
                reply,
                form,
            } = pending.remove(i);
            view["status"] = json!("expired");
            expired.0.push((self.provider.clone(), view));
            cancel(reply, form.is_some());
        }
    }

    pub fn resolve(&self, host: &Host, p: &Value) -> Result<Value, &'static str> {
        const FAILED: &str = "ACP_HOST_REQUEST_FAILED";
        if p.as_object().is_none_or(|fields| fields.len() != 7) {
            return Err(FAILED);
        }
        let mut pending = self.pending.borrow_mut();
        // 请求 ID 由宿主生成。另一端可能已处理同一条请求，此时不应提示智能体故障，
        // 更不能把迟到的授权套用到同一工具的下一次请求。
        let index = pending
            .iter()
            .position(|q| q.view["requestId"] == p["requestId"])
            .ok_or(EXPIRED)?;
        let question = &pending[index];
        if ["projectId", "taskId", "turnId", "itemId", "type"]
            .iter()
            .any(|k| p[*k] != question.view[*k])
        {
            return Err(FAILED);
        }
        if question.reply.cancelled()
            || self.interrupt.is_cancelled() && question.view.get("acpSubagent").is_none()
        {
            return Err(EXPIRED);
        }
        let response = if let Some(form) = &question.form {
            form.answer(&question.view, &p["resolution"])
                .ok_or(FAILED)?
        } else {
            json!({"outcome":decision(&question.view["acpOptions"],&p["resolution"]).ok_or(FAILED)?})
        };
        // 校验后一次性取走应答句柄，桌面与 Web 同时提交时只有首个有效答复生效。
        let Pending {
            mut view,
            reply,
            form,
        } = pending.remove(index);
        view["status"] = json!("resolved");
        if let Some(ChatQuestion::Url(id)) = form
            && response["action"] == "accept"
        {
            // 同步登记后再释放锁，防止 Agent 立即回送完成通知时丢失关联。
            let mut opened = self.opened.lock().map_err(|_| FAILED)?;
            reply.respond(response).map_err(|_| FAILED)?;
            view["externalStatus"] = json!("opened");
            if opened.len() >= 64 {
                opened.pop_front();
            }
            opened.push_back((id, view.clone()));
        } else {
            reply.respond(response).map_err(|_| FAILED)?;
        }
        if self.finished.is_cancelled() && pending.is_empty() {
            host.views
                .active
                .borrow_mut()
                .remove(view["turnId"].as_str().ok_or(FAILED)?);
            host.views.detached.notify_one();
        }
        host.pending_event(&self.provider, "pending_request.resolved", &view)
            .ok_or(FAILED)?;
        Ok(view)
    }
}

fn decision(options: &Value, resolution: &Value) -> Option<Value> {
    let choice = resolution["decision"].as_str()?;
    let id = resolution.get("optionId");
    if resolution.as_object()?.len() != 1 + usize::from(id.is_some())
        || !matches!(choice, "allow" | "deny" | "allow_for_session")
    {
        return None;
    }
    // 旧按钮只能匹配一次性选项。永久授权必须由调用方明确传入原始 optionId。
    let option = options.as_array()?.iter().find(|o| match id {
        Some(key) => o["optionId"] == *key,
        None => match choice {
            "allow" => o["kind"] == "allow_once",
            "deny" => o["kind"] == "reject_once",
            _ => false,
        },
    });
    let Some(option) = option else {
        return (choice == "deny" && id.is_none()).then(|| json!({"outcome":"cancelled"}));
    };
    if option["kind"].as_str()?.starts_with("allow") == (choice == "deny") {
        return None;
    }
    Some(json!({"outcome":"selected","optionId":option["optionId"]}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_never_infers_permanent_grants_or_accepts_duplicate_option_ids() {
        let active = Active::new("p", "t", "codex", Default::default());
        let mut input = json!({"toolCall":{"toolCallId":"run"},"options":[{"optionId":"all","name":"授权","kind":"allow_always"}]});
        let view = active.build("turn", &input).unwrap();
        assert_eq!(view["availableDecisions"], json!(["deny"]));
        let options = &view["acpOptions"];
        for resolution in [
            json!({"decision":"allow"}),
            json!({"decision":"allow_for_session"}),
            json!({"decision":"allow","optionId":"other"}),
            json!({"decision":"deny","optionId":"all"}),
        ] {
            assert!(decision(options, &resolution).is_none());
        }
        assert_eq!(
            decision(options, &json!({"decision":"allow","optionId":"all"})),
            Some(json!({"outcome":"selected","optionId":"all"}))
        );
        assert_eq!(
            decision(options, &json!({"decision":"deny"})),
            Some(json!({"outcome":"cancelled"}))
        );
        input["options"]
            .as_array_mut()
            .unwrap()
            .push(json!({"optionId":"all","name":"拒绝","kind":"reject_once"}));
        assert!(active.build("turn", &input).is_none());
    }
}
