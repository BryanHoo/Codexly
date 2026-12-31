//! 反向请求保留原始 JSON-RPC 编号（数字和字符串不能互换），客户端只拿到宿主生成的一次性 ID。
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default)]
pub(super) struct Pending(Vec<(Value, String, Arc<AtomicBool>)>);

struct Reply {
    id: Value,
    live: Weak<AtomicBool>,
    slot: mpsc::OwnedPermit<Value>,
    cancel: Value,
}

impl Reply {
    fn send(self, mut frame: Value) -> Result<()> {
        if !self
            .live
            .upgrade()
            .is_some_and(|live| live.swap(false, Ordering::AcqRel))
        {
            return Err(FAILED);
        }
        frame["id"] = self.id;
        self.slot.send(frame);
        Ok(())
    }
}

impl InteractionReply for Reply {
    fn cancelled(&self) -> bool {
        self.live
            .upgrade()
            .is_none_or(|live| !live.load(Ordering::Acquire))
    }
    fn respond(self: Box<Self>, mut value: Value) -> Result<()> {
        if value["action"] == "cancel" {
            value = self.cancel.clone()
        }
        self.send(json!({"result":value}))
    }
    fn invalid(self: Box<Self>) {
        let _ = self.send(json!({"error":{"code":-32602,"message":"Invalid request parameters"}}));
    }
}

impl Inbox {
    pub(super) async fn interaction(
        &mut self,
        frame: &Value,
        turn: &str,
        output: &mpsc::Sender<PromptEvent>,
        child: Option<Arc<Value>>,
    ) -> Result<bool> {
        let method = frame["method"].as_str().ok_or(FAILED)?;
        let p = &frame["params"];
        let owner = child
            .as_ref()
            .and_then(|v| v["sessionId"].as_str())
            .unwrap_or(&self.id);
        if p["threadId"] != owner {
            self.reject(frame)?;
            return Ok(true);
        }
        let pending = &mut self.pending.0;
        if method == "serverRequest/resolved" && frame.get("id").is_none() {
            if let Some(i) = pending
                .iter()
                .position(|(id, thread, _)| thread == owner && *id == p["requestId"])
            {
                let (_, _, live) = pending.swap_remove(i);
                if live.swap(false, Ordering::AcqRel) {
                    output
                        .send(PromptEvent::Withdraw)
                        .await
                        .map_err(|_| FAILED)?;
                }
            }
            return Ok(true);
        }
        let Some(rpc) = frame.get("id") else {
            return Ok(false);
        };
        pending.retain(|(_, _, live)| live.load(Ordering::Acquire));
        if pending.iter().any(|(key, _, _)| key == rpc) {
            return Err(FAILED);
        }
        if !(rpc.is_i64() || id(rpc).is_ok())
            || pending.len() >= 64
            || !(p["turnId"] == turn
                || (method == "mcpServer/elicitation/request" && p["turnId"].is_null()))
            || serde_json::to_vec(p).map_err(|_| FAILED)?.len() > 256 * 1024
        {
            self.reject(frame)?;
            return Ok(true);
        }
        let Some((view, kind)) = codex::approval::build(method, p) else {
            self.reject(frame)?;
            return Ok(true);
        };
        let cancel = match method {
            "item/tool/requestUserInput" => json!({"answers":{}}),
            "item/permissions/requestApproval" => json!({"permissions":{},"scope":"turn"}),
            "mcpServer/elicitation/request" => json!({"action":"cancel"}),
            _ => json!({"decision":"cancel"}),
        };
        let live = Arc::new(AtomicBool::new(true));
        let reply = Reply {
            id: rpc.clone(),
            live: Arc::downgrade(&live),
            // 先预留回包位置，防止用户已确认却因为并发回复挤满队列而丢失决定。
            slot: self
                .router
                .replies
                .clone()
                .try_reserve_owned()
                .map_err(|_| FAILED)?,
            cancel,
        };
        pending.push((rpc.clone(), owner.to_owned(), live));
        output
            .send(PromptEvent::Interaction(view, child, kind, Box::new(reply)))
            .await
            .map_err(|_| FAILED)?;
        Ok(true)
    }
}

struct PlanReply(oneshot::Sender<bool>);

impl InteractionReply for PlanReply {
    fn cancelled(&self) -> bool {
        self.0.is_closed()
    }

    fn respond(self: Box<Self>, value: Value) -> Result<()> {
        let choice = &value["outcome"];
        self.0
            .send(choice["outcome"] == "selected" && choice["optionId"] == "implement_plan")
            .map_err(|_| FAILED)
    }

    fn invalid(self: Box<Self>) {}
}

impl Thread<'_> {
    // plan 是一条已完成的消息，App Server 不会为它发出审批请求。复用两端原有计划卡片，
    // 只有本次明确选择实施才能离开计划模式。等待时仍要处理子线程、关闭与停止操作。
    pub(super) async fn approve_plan(
        &mut self,
        item: Value,
        prompt: &Prompt,
        commands: &mut mpsc::Receiver<Request>,
    ) -> Result<bool> {
        let request = json!({
            "toolCall":{"toolCallId": format!("plan-review:{}",id(&item["id"])?),
                "title":"Implement this plan?", "rawInput":{"plan":item["text"]}},
            "options":[
                {"optionId":"implement_plan","name":"Implement plan","kind":"allow_once"},
                {"optionId":"revise_plan","name":"Revise plan","kind":"reject_once"}
            ]
        });
        let (tx, mut rx) = oneshot::channel();
        prompt
            .output
            .send(PromptEvent::Interaction(
                request,
                None,
                Interaction::Tool(false),
                Box::new(PlanReply(tx)),
            ))
            .await
            .map_err(|_| FAILED)?;
        loop {
            tokio::select! {
                biased;
                _=prompt.interrupt.cancelled()=>return Ok(false),
                result=&mut rx=>return result.map_err(|_|FAILED),
                Some(request)=commands.recv()=>{
                    let result=match request.command{
                        SessionCommand::ReadState=>self.snapshot(true),
                        SessionCommand::Steer(..)=>Ok(Value::Bool(false)),
                        _=>Err(FAILED),
                    };
                    let _=request.reply.send(result);
                }
                frame=self.inbox.events.recv()=>{
                    self.idle(&frame.ok_or(FAILED)?.message).await?;
                    if self.autonomous.is_some() {return Ok(false)}
                }
            }
        }
    }
}
