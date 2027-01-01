mod form;
use super::*;
use agent_client_protocol::{Error, Responder, V1};
use std::sync::{Arc, Mutex as StateLock};

type Reply = Responder<Value, V1>;
type Response = std::result::Result<(), Error>;

pub(super) fn prompt(engine: &str, attempt: &str, name: &str, mode: &str, message: &str) -> Value {
    let id = Uuid::new_v4().to_string();
    json!({"requestId":id,"projectId":"acp-settings","taskId":engine,"turnId":attempt,
        "itemId":format!("acp:elicitation:{id}"),"type":"mcp_elicitation","acp":true,
        "status":"pending","createdAt":jiff::Timestamp::now().to_string(),"expiresAt":null,
        "serverName":name,"message":if message.is_empty(){" "}else{message},"mode":mode})
}

// 会话问卷和登录问卷只共享字段校验，不共享请求身份、应答句柄或答案。
pub(crate) enum ChatQuestion {
    Form(form::Patterns),
    Codex(Value),
    Url(String),
}

impl ChatQuestion {
    pub(crate) fn build(
        project: &str,
        task: &str,
        turn: &str,
        name: &str,
        p: &Value,
    ) -> Option<(Value, Self)> {
        if p.get("requestId").is_some() || serde_json::to_vec(p).ok()?.len() > 256 * 1024 {
            return None;
        }
        let mode = p["mode"].as_str()?;
        let mut view = prompt(task, turn, name, mode, p["message"].as_str()?);
        view["projectId"] = json!(project);
        if let Some(tool) = p.get("toolCallId") {
            let id = tool.as_str().filter(|s| !s.is_empty() && s.len() <= 1024)?;
            view["itemId"] = json!(format!("acp:tool:{id}"));
        }
        if mode == "url" {
            let url = p["url"].as_str()?;
            form::safe_url(url)?;
            view["url"] = json!(url);
            return Some((view, Self::Url(p["elicitationId"].as_str()?.into())));
        }
        if mode != "form" {
            return None;
        }
        if p["_meta"]["codex"]["delivery"] == "async" {
            view["codexAsyncQuestion"] = json!(true);
        }
        let patterns = form::map(&mut view, &p["requestedSchema"])?;
        Some((view, Self::Form(patterns)))
    }

    pub(crate) fn answer(&self, view: &Value, resolution: &Value) -> Option<Value> {
        if let Self::Codex(original) = self {
            return codex::approval::answer(view, original, resolution);
        }
        if resolution.as_object()?.len() != 2 {
            return None;
        }
        let content = resolution.get("content")?;
        match resolution["action"].as_str()? {
            "accept" => match self {
                Self::Form(patterns) if form::valid(view, patterns, content) => {
                    Some(resolution.clone())
                }
                Self::Url(_) if content.as_object()?.is_empty() => Some(json!({"action":"accept"})),
                _ => None,
            },
            action @ ("decline" | "cancel") if content.is_null() => Some(json!({"action":action})),
            _ => None,
        }
    }
}

struct Question {
    view: Value,
    bytes: usize,
    external: Option<String>,
    patterns: form::Patterns,
    reply: Option<Box<dyn InteractionReply>>,
}

#[derive(Default)]
pub(super) struct Attempt {
    engine: String,
    id: String,
    owner: OnceLock<(Value, String)>,
    questions: StateLock<Vec<Question>>,
}

impl Catalog {
    pub(super) fn attempt(&self, engine: &str, id: &str) -> Arc<Attempt> {
        let attempt = Arc::new(Attempt {
            engine: engine.into(),
            id: id.into(),
            ..Default::default()
        });
        // 同一 Agent 的认证已串行化。登记表仅保留弱引用，退出、错误和取消均随连接释放。
        let mut registry = self.attempts.borrow_mut();
        registry.retain(|_, a| a.strong_count() != 0);
        registry.insert(engine.into(), Arc::downgrade(&attempt));
        attempt
    }

    pub(crate) fn auth_elicitation(&self, p: &Value) -> Result<Value> {
        let engine = p["engine"]
            .as_str()
            .filter(|s| valid_agent_engine(s))
            .ok_or(FAILED)?;
        let input = &p["input"];
        let id = connection::attempt_id(&input["attemptId"])?;
        let fields = input.as_object().ok_or(FAILED)?.len();
        if let Some(req) = input.get("requestId") {
            if fields != 3
                || req
                    .as_str()
                    .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > 64)
                || input["resolution"]
                    .as_object()
                    .is_none_or(|m| m.len() != 2 || !m.contains_key("content"))
            {
                return Err(FAILED);
            }
        } else if fields != 1 {
            return Err(FAILED);
        }
        if engine == codefree::ENGINE {
            return self.login.answer(input, id);
        }
        let active = self
            .attempts
            .borrow()
            .get(engine)
            .and_then(|a| a.upgrade())
            .filter(|a| a.id == id);
        match active {
            Some(a) => a.answer(input),
            None if fields == 1 => Ok(json!([])),
            None => Err(FAILED),
        }
    }
}

impl InteractionReply for tokio::sync::oneshot::Sender<bool> {
    fn cancelled(&self) -> bool {
        self.is_closed()
    }
    fn respond(self: Box<Self>, value: Value) -> Result<()> {
        self.send(value["action"] == "accept").map_err(|_| FAILED)
    }
    fn invalid(self: Box<Self>) {}
}

impl Attempt {
    // 浏览器和设备码都通过已有的授权弹窗呈现。用户确认打开后仍需等待 CLI 核实登录结果。
    pub(super) async fn login(&self, url: &str, message: &str) -> Result<()> {
        // 两种 Codex 登录都携带认证信息。只在宿主校验 HTTPS 后向各端展示，普通 ACP 问卷仍可访问本机 HTTP。
        if url.len() > 16384 || form::safe_url(url).is_none_or(|url| url.scheme() != "https") {
            return Err(FAILED);
        }
        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let mut view = prompt(&self.engine, &self.id, "Codex", "url", message);
        view["url"] = json!(url);
        self.questions()?.push(Question {
            bytes: serde_json::to_vec(&view).map_err(|_| FAILED)?.len(),
            external: Some(self.id.clone()),
            view,
            patterns: HashMap::new(),
            reply: Some(Box::new(tx)),
        });
        rx.await.map_err(|_| FAILED)?.then_some(()).ok_or(FAILED)
    }

    pub(super) fn bind(&self, rpc: Value, name: &str) -> Result<()> {
        self.owner.set((rpc, name.to_owned())).map_err(|_| FAILED)
    }

    fn questions(&self) -> Result<std::sync::MutexGuard<'_, Vec<Question>>> {
        let mut pending = self.questions.lock().map_err(|_| FAILED)?;
        pending.retain(|q| q.reply.as_ref().is_none_or(|r| !r.cancelled()));
        Ok(pending)
    }

    pub(super) fn create(&self, p: &Value, reply: Reply) -> Response {
        let Some((rpc, name)) = self.owner.get() else {
            return reply.respond(json!({"action":"cancel"}));
        };
        if p.get("sessionId").is_some() == p.get("requestId").is_some() {
            return reply.respond_with_error(Error::invalid_params());
        }
        if p.get("requestId") != Some(rpc) {
            return reply.respond(json!({"action":"cancel"}));
        }
        let mut items = self.questions().map_err(|_| Error::internal_error())?;
        if items.iter().filter(|q| q.reply.is_some()).count() >= 64 {
            return reply.respond_with_error(Error::invalid_params());
        }
        let build = || -> Option<Question> {
            let mode = p["mode"].as_str()?;
            let mut view = prompt(&self.engine, &self.id, name, mode, p["message"].as_str()?);
            let mut patterns = HashMap::new();
            let mut external = None;
            match mode {
                "url" => {
                    let id = p["elicitationId"].as_str()?;
                    let raw = p["url"].as_str()?;
                    if items.iter().any(|q| q.external.as_deref() == Some(id))
                        || form::safe_url(raw).is_none()
                    {
                        return None;
                    }
                    external = Some(id.into());
                    view["url"] = json!(raw);
                }
                "form" => patterns = form::map(&mut view, &p["requestedSchema"])?,
                _ => return None,
            }
            // 公开列表必须能放进宿主的单帧预算，避免轮询时因超大问卷关闭整个宿主。
            let bytes = serde_json::to_vec(&view).ok()?.len();
            if bytes + items.iter().map(|q| q.bytes).sum::<usize>() > 4 * 1024 * 1024 {
                return None;
            }
            Some(Question {
                view,
                bytes,
                external,
                patterns,
                reply: None,
            })
        };
        let Some(mut question) = build() else {
            return reply.respond_with_error(Error::invalid_params());
        };
        question.reply = Some(Box::new(reply));
        items.push(question);
        Ok(())
    }

    pub(super) fn notification(&self, msg: &agent_client_protocol::UntypedMessage) {
        // SDK 已标记取消的响应器。即使用户不再轮询，也及时释放并向 Agent 回报取消。
        if let Ok(mut items) = self.questions()
            && msg.method() == "elicitation/complete"
            && let Some(id) = msg.params()["elicitationId"].as_str()
        {
            items.retain(|q| q.reply.is_some() || q.external.as_deref() != Some(id));
        }
    }

    fn answer(&self, input: &Value) -> Result<Value> {
        let mut items = self.questions()?;
        if let Some(id) = input.get("requestId") {
            let index = items
                .iter()
                .position(|q| q.reply.is_some() && q.view["requestId"] == *id)
                .ok_or(FAILED)?;
            let q = &mut items[index];
            let resolution = &input["resolution"];
            let content = &resolution["content"];
            let action = resolution["action"].as_str().ok_or(FAILED)?;
            let response = match action {
                "accept"
                    if q.external.is_some()
                        && content.as_object().is_some_and(|m| m.is_empty()) =>
                {
                    json!({"action":"accept"})
                }
                "accept" if q.external.is_none() && form::valid(&q.view, &q.patterns, content) => {
                    resolution.clone()
                }
                "decline" | "cancel" if content.is_null() => json!({"action":action}),
                _ => return Err(FAILED),
            };
            // 校验通过才消费答复权。URL 被接受后仅保留展示状态，直到同一连接通知完成。
            q.reply
                .take()
                .ok_or(FAILED)?
                .respond(response)
                .map_err(|_| FAILED)?;
            let mut q = items.remove(index);
            if action == "accept" && q.external.is_some() {
                q.view["status"] = json!("resolved");
                q.view["externalStatus"] = json!("opened");
                if items.iter().filter(|q| q.reply.is_none()).count() >= 64
                    && let Some(i) = items.iter().position(|q| q.reply.is_none())
                {
                    items.remove(i);
                }
                items.push(q);
            }
        }
        Ok(Value::Array(
            items
                .iter()
                .filter(|q| q.reply.is_some())
                .chain(items.iter().filter(|q| q.reply.is_none()))
                .map(|q| q.view.clone())
                .collect(),
        ))
    }
}
