use super::*;
use codex::items::{message, project};

// 输入已由任务层核对工作区与附件并生成私有副本。这里只序列化引用，绝不重新打开传入的路径。
fn input(blocks: Vec<Value>) -> Result<Vec<Value>> {
    blocks
        .into_iter()
        .map(|mut block| match block["type"].as_str().ok_or(FAILED)? {
            "text" => Ok(block),
            "image" => {
                let mime = block["mimeType"].as_str().ok_or(FAILED)?;
                let prefix = format!("data:{mime};base64,");
                let Value::String(mut data) = block["data"].take() else {
                    return Err(FAILED);
                };
                data.insert_str(0, &prefix);
                let mut image = json!({"type":"image"});
                image["url"] = Value::String(data);
                Ok(image)
            }
            "resource_link" => {
                let name = block["name"].as_str().ok_or(FAILED)?;
                let uri = block["uri"].as_str().ok_or(FAILED)?;
                Ok(json!({"type":"text","text":format!("[{name}]({uri})")}))
            }
            _ => Err(FAILED),
        })
        .collect()
}

#[derive(Default)]
pub(super) struct Stream {
    partial: HashMap<String, String>,
    bytes: usize,
    review: Option<Value>,
}

impl Stream {
    // completed 携带完整结果。对已发布的增量逐字校验，只补发未见后缀，也兼容完全没有 delta 的服务。
    pub(super) fn updates(&mut self, method: &str, p: &Value) -> Result<Vec<Value>> {
        let update = match method {
            "item/agentMessage/delta" | "item/reasoning/summaryTextDelta" | "item/plan/delta" => {
                let key = id(&p["itemId"])?;
                let delta = p["delta"].as_str().ok_or(FAILED)?;
                self.bytes += delta.len();
                if self.bytes > 16 * 1024 * 1024 || self.partial.len() >= 1024 {
                    return Err(FAILED);
                }
                self.partial
                    .entry(key.to_owned())
                    .or_default()
                    .push_str(delta);
                message(
                    if method == "item/reasoning/summaryTextDelta" {
                        "agent_thought_chunk"
                    } else {
                        "agent_message_chunk"
                    },
                    key,
                    delta,
                )
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let done = method == "item/completed";
                let mut updates = project(item, done)?;
                // 新版 CLI 还会以 agentMessage 再送一份审查结果，旧版仅在结束事件携带正文。
                if done && item["type"] == "exitedReviewMode" {
                    self.review = updates.pop();
                    return Ok(vec![]);
                }
                if done && item["type"] == "agentMessage" {
                    self.review = None;
                }
                if done && let Some(previous) = self.partial.remove(id(&item["id"])?) {
                    self.bytes -= previous.len();
                    if let Some(first) = updates.first_mut()
                        && let Some(text) = first["content"]["text"].as_str()
                    {
                        if let Some(rest) = text.strip_prefix(&previous)
                            && !rest.is_empty()
                        {
                            first["content"]["text"] = json!(rest);
                        } else {
                            updates.remove(0);
                        }
                    }
                }
                return Ok(updates);
            }
            "item/commandExecution/outputDelta" => {
                json!({"sessionUpdate":"tool_call_update","toolCallId":id(&p["itemId"])?,"_meta":{"codexly.dev/commandOutputDelta":p["delta"]}})
            }
            "thread/tokenUsage/updated" => {
                let usage = &p["tokenUsage"];
                json!({"sessionUpdate":"usage_update","used":usage["last"]["totalTokens"],
                    "size":usage["modelContextWindow"].as_u64().unwrap_or(0),"_meta":{"codexly.dev/turnOutputTokens":usage["last"]["outputTokens"]}})
            }
            "turn/plan/updated" => {
                let entries: Vec<_> = p["plan"]
                    .as_array()
                    .ok_or(FAILED)?
                    .iter()
                    .filter_map(|step| {
                        let text = step["step"].as_str().filter(|s| !s.is_empty())?;
                        let status = match step["status"].as_str() {
                            Some("completed") => "completed",
                            Some("inProgress") => "in_progress",
                            _ => "pending",
                        };
                        Some(json!({"content":text,"status":status}))
                    })
                    .collect();
                json!({"sessionUpdate":"plan","entries":entries})
            }
            _ => return Ok(vec![]),
        };
        Ok(vec![update])
    }
}

enum Outcome {
    Done,
    Interrupted,
    Implement,
    Answers(Vec<Value>),
}

async fn failure<T>(output: &mpsc::Sender<PromptEvent>, error: &Value) -> Result<T> {
    let message = error["message"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Codex 执行失败");
    let _ = output
        .send(PromptEvent::Failed(settings::redact(message.to_owned())))
        .await;
    Err(FAILED)
}

impl Thread<'_> {
    async fn steer(&self, turn: &str, blocks: Vec<Value>) -> Result<bool> {
        let mut params = json!({"threadId":self.inbox.id,"expectedTurnId":turn,"clientUserMessageId":Uuid::new_v4().to_string()});
        params["input"] = Value::Array(input(blocks)?);
        let frame = timeout(
            Duration::from_secs(25),
            self.server.client.call("turn/steer", params),
        )
        .await
        .map_err(|_| FAILED)??;
        if frame["result"]["turnId"] == turn {
            return Ok(true);
        }
        // 仅明确未接收才能退回排队路径，超时、断连及跨回合响应的送达状态未知。
        if frame["error"]["code"] == -32600
            && frame["error"]["message"] == "no active turn to steer"
        {
            return Ok(false);
        }
        Err(FAILED)
    }

    pub(super) async fn prompt(
        &mut self,
        prompt: Prompt,
        commands: &mut mpsc::Receiver<Request>,
    ) -> Result<Value> {
        if prompt.interrupt.is_cancelled() {
            return Ok(json!("cancelled"));
        }
        self.updates.lock().map_err(|_| FAILED)?.output = Some(prompt.output.clone());
        self.publish().await?;
        let result = self.run_turn(prompt, commands).await;
        {
            let mut state = self.updates.lock().map_err(|_| FAILED)?;
            state.output = None;
            state.prompted = true;
            state.rewind.working = self.autonomous.is_some() || self.family.tree.has_work();
            state.publish_activity();
        }
        self.publish().await?;
        result
    }

    async fn run_turn(
        &mut self,
        mut prompt: Prompt,
        commands: &mut mpsc::Receiver<Request>,
    ) -> Result<Value> {
        let mut command = match self.command(&prompt).await {
            Ok(commands::Command::Done) => return Ok(json!("end_turn")),
            Ok(commands::Command::Turn(id)) => Some(id),
            Ok(commands::Command::Prompt) => None,
            Err(_) => {
                return failure(
                    &prompt.output,
                    &json!({"message":"Codex 命令执行失败，请检查命令参数和当前会话状态。"}),
                )
                .await;
            }
        };
        let mut client_id = Uuid::new_v4().to_string();
        loop {
            let turn = if let Some(id) = command.take() {
                id
            } else {
                if prompt.interrupt.is_cancelled() {
                    return Ok(json!("cancelled"));
                }
                let mut params = json!({"threadId":self.inbox.id,"clientUserMessageId":client_id});
                params["input"] = Value::Array(input(std::mem::take(&mut prompt.blocks))?);
                let start = timeout(
                    Duration::from_secs(30),
                    self.server.client.call("turn/start", params),
                )
                .await
                .map_err(|_| FAILED)??;
                if let Some(error) = start.get("error") {
                    return failure(&prompt.output, error).await;
                }
                id(&start["result"]["turn"]["id"])?.to_owned()
            };
            match self.wait_turn(&turn, &prompt, commands).await? {
                Outcome::Done => return Ok(json!("end_turn")),
                Outcome::Interrupted => return Ok(json!("cancelled")),
                Outcome::Answers(blocks) => {
                    prompt.blocks = blocks;
                    client_id = Uuid::new_v4().to_string();
                }
                Outcome::Implement => {
                    // 模式变更只影响协作方式，沿用原会话权限。先等待服务端确认，停止后不得再发请求。
                    self.configure(Some(json!({"collaboration_mode":"default"})), false)
                        .await?;
                    client_id = format!("{}{}", codex::items::IMPLEMENT_PREFIX, Uuid::new_v4());
                    prompt
                        .blocks
                        .push(json!({"type":"text","text":codex::items::IMPLEMENT}));
                }
            }
        }
    }

    async fn wait_turn(
        &mut self,
        turn: &str,
        prompt: &Prompt,
        commands: &mut mpsc::Receiver<Request>,
    ) -> Result<Outcome> {
        let thread = self.inbox.id.clone();
        let client = &self.server.client;
        let mut plan = None;
        let mut asked = BTreeSet::new();
        let (answers, mut replies) = mpsc::channel::<String>(64);
        let mut unsent = Vec::new();
        let mut stream = Stream::default();
        let interrupt = async {
            prompt.interrupt.cancelled().await;
            let _ = prompt.output.send(PromptEvent::Interrupted).await;
            let _ = timeout(Duration::from_secs(5), async {
                let _ = client
                    .request("turn/interrupt", json!({"threadId":thread,"turnId":turn}))
                    .await;
                std::future::pending::<()>().await
            })
            .await;
        };
        tokio::pin!(interrupt);
        loop {
            let frame = tokio::select! {
                biased;
                ()=&mut interrupt=>{commands.close();return Ok(Outcome::Interrupted)},
                Some(text)=replies.recv(), if !prompt.interrupt.is_cancelled()=>{
                    let block=json!({"type":"text","text":text});
                    // 只向问题所在的活动回合投递。明确拒收时等待其成功结束，避免重复投递或抢占另一个回合。
                    let accepted = unsent.is_empty() && tokio::select! {
                        biased;
                        _=prompt.interrupt.cancelled()=>continue,
                        result=self.steer(turn,vec![block.clone()])=>result?,
                    };
                    if !accepted {
                        unsent.push(block);
                    }
                    continue
                }
                Some(request)=commands.recv()=>{
                    let result=match request.command{
                        SessionCommand::ReadState=>self.snapshot(true),
                        SessionCommand::Goal(action)=>self.goal(&action,None).await,
                        SessionCommand::Steer(_,blocks) if !prompt.interrupt.is_cancelled()=>tokio::select!{
                            biased;
                            _=prompt.interrupt.cancelled()=>Err(FAILED),
                            result=self.steer(turn,blocks)=>result.map(Value::Bool),
                        },
                        SessionCommand::Steer(..)=>Ok(Value::Bool(false)),
                        _=>Err(FAILED)
                    };
                    let _=request.reply.send(result);
                    continue
                }
                event=self.inbox.events.recv()=>event.ok_or(FAILED)?,
            };
            let msg = &frame.message;
            if self.reverted(msg)? || self.child(msg).await? || self.goal_event(msg).await? {
                continue;
            }
            if let Some((other, _)) = &self.autonomous
                && other != turn
                && (msg["params"]["turnId"] == *other || msg["params"]["turn"]["id"] == *other)
            {
                self.idle(msg).await?;
                continue;
            }
            if self
                .inbox
                .interaction(msg, turn, &prompt.output, None)
                .await?
            {
                continue;
            }
            let method = msg["method"].as_str().ok_or(FAILED)?;
            if method == "thread/closed" {
                return Err(FAILED);
            }
            let p = &msg["params"];
            if p["threadId"] != thread
                || p.get("turnId").is_some_and(|v| v.is_string() && v != turn)
            {
                continue;
            }
            if method == "turn/completed" && p["turn"]["id"] == turn {
                if let Some(review) = stream.review.take() {
                    prompt
                        .output
                        .send(PromptEvent::Update(review))
                        .await
                        .map_err(|_| FAILED)?;
                }
                return match p["turn"]["status"].as_str() {
                    Some("completed") if p["turn"]["error"].is_null() => {
                        // 封闭当前回合的接收端再取走已确认的尾部回答。迟到的提交不会落到下个回合。
                        replies.close();
                        while let Ok(text) = replies.try_recv() {
                            unsent.push(json!({"type":"text","text":text}));
                        }
                        if !asked.is_empty() {
                            prompt
                                .output
                                .send(PromptEvent::Withdraw)
                                .await
                                .map_err(|_| FAILED)?;
                        }
                        if !unsent.is_empty() {
                            return Ok(Outcome::Answers(unsent));
                        }
                        if let Some(item) = plan
                            && self.state.values()?["collaboration_mode"] == "plan"
                        {
                            let approved = self.approve_plan(item, prompt, commands).await?;
                            if prompt.interrupt.is_cancelled() {
                                return Ok(Outcome::Interrupted);
                            }
                            if approved {
                                return Ok(Outcome::Implement);
                            }
                        }
                        Ok(Outcome::Done)
                    }
                    Some("interrupted") => Ok(Outcome::Interrupted),
                    _ => failure(&prompt.output, &p["turn"]["error"]).await,
                };
            }
            if method == "item/completed"
                && p["turnId"] == turn
                && p["item"]["type"] == "plan"
                && p["item"]["text"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
            {
                plan = Some(p["item"].clone());
            }
            for update in stream.updates(method, p)? {
                if update["sessionUpdate"] == "usage_update" {
                    self.updates.lock().map_err(|_| FAILED)?.notify(&update)
                }
                prompt
                    .output
                    .send(PromptEvent::Update(update))
                    .await
                    .map_err(|_| FAILED)?;
            }
            let item = &p["item"];
            if method == "item/completed"
                && p["turnId"] == turn
                && item["type"] == "agentMessage"
                && item["delivery"] == "async"
                && item["questions"].is_array()
                && asked.len() < 64
                && asked.insert(id(&item["id"])?.to_owned())
            {
                codex::questions::ask(item, prompt, &answers).await?;
            }
        }
    }
}
