use crate::*;
use agent_client_protocol::v1::schema::{ContentBlock, PromptRequest};
use futures_util::StreamExt;
use reqwest::Method;
use std::collections::HashSet;
use tokio::sync::{Notify, oneshot};
use tokio_util::io::StreamReader;

pub struct Running {
    pub cancel: CancellationToken,
    pub steer: mpsc::Sender<Steer>,
}

pub struct Steer {
    parts: Vec<Value>,
    reply: oneshot::Sender<Result<Value>>,
}

struct Turn<'a> {
    cx: &'a Connection,
    id: &'a str,
    cancel: &'a CancellationToken,
    caps: Capabilities,
    server: Arc<Server>,
    cwd: PathBuf,
    path: String,
    limit: Option<u64>,
    approval: watch::Receiver<String>,
}

fn stop(reason: &str) -> Value {
    json!({"stopReason":reason})
}

fn prompt_parts(blocks: Vec<ContentBlock>) -> Result<Vec<Value>> {
    blocks.into_iter().map(output::prompt_part).collect()
}

impl State {
    pub async fn steer(&self, prompt: PromptRequest) -> Result<Value> {
        let idle = || json!({"outcome":"promptRequired","reason":"noRunningTurn"});
        let (tx, cancel) = {
            let turns = self.turns.lock().await;
            let Some(turn) = turns.get(prompt.session_id.0.as_ref()) else {
                return Ok(idle());
            };
            (turn.steer.clone(), turn.cancel.clone())
        };
        if cancel.is_cancelled() || !self.server().supports_steering() {
            return Ok(idle());
        }
        if prompt.prompt.is_empty() {
            return Err(Error::invalid_params());
        }
        let parts = prompt_parts(prompt.prompt)?;
        let (reply, receipt) = oneshot::channel();
        if tx.send(Steer { parts, reply }).await.is_err() {
            return Ok(idle());
        }
        match receipt.await {
            Ok(result) => result,
            // 中断可能与原生写入重叠，此时不能让宿主把消息当作未发送而重试。
            Err(_) if cancel.is_cancelled() => Err(Error::request_cancelled()),
            Err(_) => Ok(idle()),
        }
    }

    pub async fn prompt(
        &self,
        cx: &Connection,
        id: &str,
        blocks: Vec<ContentBlock>,
        cancel: &CancellationToken,
        requests: mpsc::Receiver<Steer>,
    ) -> Result<Value> {
        self.server().check_auth()?;
        let handle = self.session(id).await?;
        let session = handle.lock().await;
        let turn = Turn {
            cx,
            id,
            cancel,
            caps: *self.caps.lock().await,
            server: session.server.clone(),
            cwd: session.cwd.clone(),
            path: session_path(id)?,
            limit: session.model().and_then(|m| m["limit"].as_u64()),
            approval: session.approval.subscribe(),
        };
        let model = session.value("model").to_owned();
        let mode = session.value("mode").to_owned();
        let variant = session.value("thought_level").to_owned();
        let catalog = session.catalog.clone();
        drop(session);
        let result = turn
            .submit(blocks, &model, &mode, &variant, &catalog, requests)
            .await;
        if cancel.is_cancelled() {
            return Ok(stop("cancelled"));
        }
        if let Err(error) = &result
            && turn.caps.notices
        {
            turn.notify(
                json!({"sessionUpdate":"notice","severity":"error","title":error.message}),
            )?;
        }
        result
    }
}

impl Turn<'_> {
    fn notify(&self, update: Value) -> Result<()> {
        notify(self.cx, self.id, update)
    }

    async fn abort(&self) -> bool {
        matches!(
            timeout(
                Duration::from_secs(3),
                self.server
                    .post(&format!("{}/abort", self.path), &self.cwd, &json!({}))
            )
            .await,
            Ok(Ok(Value::Bool(true)))
        )
    }

    async fn submit(
        &self,
        blocks: Vec<ContentBlock>,
        model: &str,
        mode: &str,
        variant: &str,
        catalog: &session::Catalog,
        mut requests: mpsc::Receiver<Steer>,
    ) -> Result<Value> {
        let mut parts = prompt_parts(blocks)?;
        let joined = parts
            .iter()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let input = joined.trim();
        let slash = input
            .strip_prefix('/')
            .map(|s| s.split_once(char::is_whitespace).unwrap_or((s, "")));
        let (provider, name) = model.split_once('/').unwrap_or(("", ""));
        if parts.len() == 1 && input == "/usage" {
            drop(requests);
            let snapshot = tokio::select! {
                _ = self.cancel.cancelled() => return Ok(stop("cancelled")),
                result = self.server.get(quota::PATH,&self.cwd) => result?,
            };
            let description = quota::summary(&snapshot);
            self.notify(if self.caps.notices {
                json!({"sessionUpdate":"notice","severity":"info","title":"CodeFree O 剩余额度","description":description})
            } else {
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":description}})
            })?;
            return Ok(stop("end_turn"));
        }
        if matches!(slash, Some(("compact", _))) {
            drop(requests);
            return self.compact(provider, name).await;
        }
        let command = if let Some((cmd, args)) = slash
            && cmd != "usage"
            && !cmd.is_empty()
        {
            let commands = tokio::select! {
                _ = self.cancel.cancelled() => return Ok(stop("cancelled")),
                result = catalog.commands(&self.server,&self.cwd) => result?,
            };
            commands
                .iter()
                .any(|c| c["name"] == cmd)
                .then_some((cmd, args.trim_start()))
        } else {
            None
        };
        // 先订阅再提交，避免丢失服务在 HTTP 响应前发出的首批事件。
        let stream = tokio::select! {
            _ = self.cancel.cancelled() => return Ok(stop("cancelled")),
            result = self.server.request(Method::GET,"/event",&self.cwd,None) => result?,
        };
        let prompt_config = || {
            let mut body = json!({});
            if !model.is_empty() {
                body["model"] = json!({"providerID":provider,"modelID":name});
            }
            if !mode.is_empty() {
                body["agent"] = json!(mode);
            }
            if !variant.is_empty() {
                body["variant"] = json!(variant);
            }
            body
        };
        let mut body = prompt_config();
        if let Some((cmd, args)) = command {
            body["command"] = json!(cmd);
            body["arguments"] = json!(args);
            parts.retain(|p| p["type"] == "file");
            if !model.is_empty() {
                body["model"] = json!(model);
            }
        }
        body["parts"] = Value::Array(parts);
        if self.cancel.is_cancelled() {
            return Ok(stop("cancelled"));
        }
        let path = format!(
            "{}/{}",
            self.path,
            if command.is_some() {
                "command"
            } else {
                "prompt_async"
            }
        );
        let submit = self
            .server
            .request(Method::POST, &path, &self.cwd, Some(&body));
        tokio::pin!(submit);
        // prompt_async 确认接收后才能中断。command 等到整轮结束才响应，必须并行处理工具交互。
        if command.is_none() {
            submit.as_mut().await?;
        }
        let busy = Notify::new();
        let mut children = HashMap::new();
        let work = async {
            let events = self.events(stream, &busy, &mut children);
            tokio::pin!(events);
            let mut wait_command = command.is_some();
            // 等原生循环进入 busy 再放行。权限和问卷可能挂起事件处理，引导仍需独立响应。
            let mut ready = false;
            loop {
                tokio::select! {
                    biased;
                    result = &mut submit, if wait_command => {
                        result?;
                        wait_command = false;
                    }
                    result = &mut events => return result,
                    _ = busy.notified(), if !ready => ready = true,
                    Some(request) = requests.recv(), if ready && !self.cancel.is_cancelled() => {
                        if request.reply.is_closed() {
                            continue;
                        }
                        // 写入附件可能触发审批，期间继续消费事件。先收到终态时无法确认交付，禁止重发。
                        tokio::select! {
                            biased;
                            result = &mut events => {
                                let _ = request.reply.send(Err(failure("CodeFree O 引导结果未知")));
                                return result;
                            }
                            receipt = self.inject(prompt_config(), request.parts) => {
                                let _ = request.reply.send(receipt);
                            }
                        }
                    }
                }
            }
        };
        let result = {
            tokio::pin!(work);
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => {
                    // 未确认时继续等原生终态，禁止迟到的 abort 误伤下一轮。
                    if !self.abort().await {
                        let _ = work.await;
                    }
                    Ok(stop("cancelled"))
                }
                result = &mut work => {
                    if result.is_err() && !self.server.exited.is_cancelled() {
                        self.abort().await;
                    }
                    result
                }
            }
        };
        // abort 确认后不会再消费 SSE。同步撤下运行状态，不能让宿主一直等待子会话。
        if self.caps.subagents {
            for (id, child) in children {
                let state = if self.cancel.is_cancelled() {
                    json!({"state":"idle","stopReason":"cancelled"})
                } else if child.state["state"] == "idle" {
                    child.state
                } else {
                    json!({"state":"unknown"})
                };
                subagent::update(self.cx, self.id, &id, state)?;
            }
        }
        result
    }

    async fn inject(&self, mut body: Value, parts: Vec<Value>) -> Result<Value> {
        // 与首发共用 v1 消息历史。noReply 只追加输入，下一步由正在执行的循环读取；
        // 即便在提交边界变为空闲，也不会另起一轮。v2 的 delivery 写入独立的消息历史。
        body["parts"] = Value::Array(parts);
        body["noReply"] = json!(true);
        let message = timeout(
            Duration::from_secs(20),
            self.server
                .post(&format!("{}/message", self.path), &self.cwd, &body),
        )
        .await
        .map_err(|_| failure("CodeFree O 引导回执超时"))??;
        let info = &message["info"];
        if info["role"] != "user" || info["sessionID"] != self.id || text(&info["id"]).is_empty() {
            return Err(failure("CodeFree O 未确认引导消息"));
        }
        Ok(json!({"outcome":"injected"}))
    }

    async fn compact(&self, provider: &str, name: &str) -> Result<Value> {
        let id = uuid::Uuid::new_v4().to_string();
        let update = |status: &str| {
            if self.caps.compaction {
                self.notify(
                    json!({"sessionUpdate":"compaction_update","compactionId":id,"status":status}),
                )?;
            }
            Ok::<_, Error>(())
        };
        if self.cancel.is_cancelled() {
            return Ok(stop("cancelled"));
        }
        update("in_progress")?;
        let path = format!("{}/summarize", self.path);
        let body = json!({"providerID":provider,"modelID":name,"auto":false});
        let result = tokio::select! {
            _ = self.cancel.cancelled() => {
                self.abort().await;
                update("cancelled")?;
                return Ok(stop("cancelled"));
            }
            result = self.server.post(&path,&self.cwd,&body) => result,
        };
        if matches!(result, Ok(Value::Bool(true))) {
            update("completed")?;
            Ok(stop("end_turn"))
        } else {
            update("failed")?;
            self.abort().await;
            Err(result
                .err()
                .unwrap_or_else(|| failure("CodeFree O 未完成压缩")))
        }
    }

    async fn idle(&self) {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let status = timeout(
                Duration::from_secs(3),
                self.server.get("/session/status", &self.cwd),
            )
            .await;
            if let Ok(Ok(Value::Object(map))) = status
                && map.get(self.id).is_none_or(|s| s["type"] == "idle")
            {
                return;
            }
        }
    }

    fn track<'a>(
        &'a self,
        children: &mut HashMap<String, subagent::Child<'a>>,
        id: &str,
        part: &Value,
    ) -> Result<()> {
        let state = &part["state"];
        match text(&state["status"]) {
            "running" if !children.contains_key(id) => {
                if self.caps.subagents {
                    subagent::announce(self.cx, self.id, id, part, json!({"state":"running"}))?;
                }
                children.insert(
                    id.to_owned(),
                    subagent::Child {
                        output: output::Output::new(self.cx, id, &self.cwd),
                        state: Value::Null,
                    },
                );
            }
            // 子会话的 idle 先于 task 回执。等回执再收尾，保留子代理实际的拒绝、错误或中断原因。
            "error" | "completed" => {
                if let Some(child) = children.remove(id)
                    && self.caps.subagents
                {
                    subagent::update(
                        self.cx,
                        self.id,
                        id,
                        subagent::final_state(state, child.state),
                    )?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn events<'a>(
        &'a self,
        stream: reqwest::Response,
        busy: &Notify,
        children: &mut HashMap<String, subagent::Child<'a>>,
    ) -> Result<Value> {
        let reader = StreamReader::new(stream.bytes_stream().map_err(io::Error::other));
        let mut lines = FramedRead::new(reader, LinesCodec::new_with_max_length(64 * 1024 * 1024));
        let mut root = output::Output::new(self.cx, self.id, &self.cwd);
        let mut owned = HashSet::new();
        let mut anchored = false;
        let mut warnings = HashSet::new();
        let mut reason = "end_turn";
        let mut approval = self.approval.clone();
        loop {
            // 只在本会话有进展时重置静默计时。心跳、其他会话以及慢查询都不能阻塞 SSE。
            let idle = self.idle();
            tokio::pin!(idle);
            let event: Value = loop {
                let line = tokio::select! {
                    biased;
                    line = lines.next() => line,
                    _ = &mut idle => return Ok(stop("cancelled")),
                };
                let Some(Ok(line)) = line else {
                    return Err(failure("CodeFree O 事件流提前结束"));
                };
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let event: Value =
                    serde_json::from_str(data).map_err(|_| failure("CodeFree O 事件格式无效"))?;
                let p = &event["properties"];
                let id = text(&p["sessionID"]);
                if id == self.id {
                    break event;
                }
                // /event 为同目录所有会话共用。原生会话归属与父工具委派必须同时成立，
                // 其他会话不能触发审批、泄露正文或重置本轮的静默计时。
                if matches!(text(&event["type"]), "session.created" | "session.updated")
                    && p["info"]["id"] == id
                    && subagent::owned(self.id, &self.cwd, &p["info"])
                {
                    owned.insert(id.to_owned());
                }
                if children.contains_key(id) && owned.contains(id) {
                    break event;
                }
            };
            let p = &event["properties"];
            let id = text(&p["sessionID"]);
            let info = &p["info"];
            let kind = text(&event["type"]);
            let target = if self.caps.subagents { id } else { self.id };
            // 子代理只共享正文、计划和交互处理。子会话的 idle、错误、用量和标题不能改变父回合。
            let output = match children.get_mut(id) {
                None => &mut root,
                Some(child) => match kind {
                    "permission.asked" | "question.asked" => &mut child.output,
                    _ if !self.caps.subagents => continue,
                    "message.updated" if info["role"] == "assistant" => {
                        child
                            .output
                            .assistants
                            .insert(string(&info["id"])?.to_owned());
                        child.state = subagent::outcome(info);
                        continue;
                    }
                    "session.error" => {
                        child.state = subagent::outcome(p);
                        continue;
                    }
                    "message.part.updated" | "message.part.delta" | "todo.updated" => {
                        &mut child.output
                    }
                    _ => continue,
                },
            };
            match kind {
                "session.status" if p["status"]["type"] == "busy" => busy.notify_one(),
                "message.updated"
                    if info["role"] == "user" && !anchored && !text(&info["id"]).is_empty() =>
                {
                    // 回放靠首条用户消息的原生 ID 归并引导。只回传标识，避免重复传输正文和大附件。
                    self.notify(
                        json!({"sessionUpdate":"user_message_chunk","messageId":info["id"],
                        "content":{"type":"text","text":""}}),
                    )?;
                    anchored = true;
                }
                "codefree.quota.warning" | "codefree.quota.exhausted" if self.caps.notices => {
                    if let Some(notice) = quota::notice(kind, p) {
                        if let Ok(id) = string(&p["notification"]["eventId"])
                            && !warnings.insert(id.to_owned())
                        {
                            continue;
                        }
                        self.notify(notice)?;
                    }
                }
                "message.updated" if info["role"] == "assistant" => {
                    output.assistants.insert(string(&info["id"])?.to_owned());
                    reason = match text(&info["finish"]) {
                        "content-filter" => "refusal",
                        "length" => "max_tokens",
                        _ => "end_turn",
                    };
                    let tokens = &info["tokens"];
                    if let Some(limit) = self.limit
                        && info["finish"].is_string()
                        && tokens.is_object()
                    {
                        let used = [
                            &tokens["input"],
                            &tokens["output"],
                            &tokens["cache"]["read"],
                            &tokens["cache"]["write"],
                        ]
                        .into_iter()
                        .filter_map(Value::as_u64)
                        .fold(0u64, u64::saturating_add);
                        self.notify(json!({
                            "sessionUpdate": "usage_update", "size": limit, "used": used
                        }))?;
                    }
                }
                "message.part.updated"
                    if output.assistants.contains(text(&p["part"]["messageID"])) =>
                {
                    let part = &p["part"];
                    output.part(part, false)?;
                    if id == self.id
                        && let Some(child) = subagent::task_id(id, part)
                    {
                        self.track(children, child, part)?;
                    }
                }
                "message.part.delta"
                    if p["field"] == "text"
                        && output.assistants.contains(text(&p["messageID"])) =>
                {
                    output.delta(text(&p["partID"]), text(&p["delta"]))?;
                }
                "todo.updated" => {
                    let entries: Vec<_> = array(&p["todos"])
                        .iter()
                        .filter(|t| t["status"] != "cancelled")
                        .map(|t| {
                            let status = match text(&t["status"]) {
                                s @ ("in_progress" | "completed") => s,
                                _ => "pending",
                            };
                            let priority = match text(&t["priority"]) {
                                s @ ("high" | "low") => s,
                                _ => "medium",
                            };
                            json!({"content": t["content"], "status": status, "priority": priority})
                        })
                        .collect();
                    notify(
                        self.cx,
                        target,
                        json!({"sessionUpdate": "plan", "entries": entries}),
                    )?;
                }
                "session.updated" if info["title"].is_string() => {
                    let mut update = json!({
                        "sessionUpdate": "session_info_update", "title": info["title"]
                    });
                    if let Some(at) = timestamp(&info["time"]["updated"]) {
                        update["updatedAt"] = json!(at);
                    }
                    self.notify(update)?;
                }
                "session.next.compaction.started" | "session.next.compaction.ended"
                    if self.caps.compaction =>
                {
                    let done = kind.ends_with("ended");
                    let mut update = json!({
                        "sessionUpdate": "compaction_update", "compactionId": p["messageID"],
                        "status": if done { "completed" } else { "in_progress" }
                    });
                    if done && p["text"].is_string() {
                        update["summary"] = json!([{"type": "text", "text": p["text"]}]);
                    }
                    self.notify(update)?;
                }
                "session.next.compaction.delta"
                    if self.caps.compaction && p["text"].is_string() =>
                {
                    self.notify(json!({
                        "sessionUpdate": "compaction_summary_chunk", "compactionId": p["messageID"],
                        "content": {"type": "text", "text": p["text"]}
                    }))?;
                }
                "permission.asked" => {
                    let path = format!("/permission/{}/reply", segment(string(&p["id"])?)?);
                    let reply =
                        interaction::permission(self.cx, target, p, &mut approval, self.cancel)
                            .await?;
                    self.server
                        .post(&path, &self.cwd, &json!({"reply": reply}))
                        .await?;
                }
                "question.asked" => {
                    let id = segment(string(&p["id"])?)?;
                    let (action, answer) =
                        interaction::question(self.cx, target, p, self.caps.form, self.cancel)
                            .await?;
                    self.server
                        .post(&format!("/question/{id}/{action}"), &self.cwd, &answer)
                        .await?;
                }
                "session.error" => {
                    let error = &p["error"];
                    let message = server::error_message(error).unwrap_or_else(|| {
                        error["name"]
                            .as_str()
                            .unwrap_or("CodeFree O 执行失败")
                            .to_owned()
                    });
                    return Err(failure(message));
                }
                "session.idle" => return Ok(stop(reason)),
                "session.status" if p["status"]["type"] == "idle" => return Ok(stop(reason)),
                _ => {}
            }
        }
    }
}
