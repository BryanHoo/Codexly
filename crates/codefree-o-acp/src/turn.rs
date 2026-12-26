use crate::*;
use agent_client_protocol::v1::schema::ContentBlock;
use futures_util::StreamExt;
use reqwest::Method;
use std::collections::HashSet;
use tokio_util::io::StreamReader;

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

impl State {
    pub async fn prompt(
        &self,
        cx: &Connection,
        id: &str,
        blocks: Vec<ContentBlock>,
        cancel: &CancellationToken,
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
        let result = turn.submit(blocks, &model, &mode, &variant, &catalog).await;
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
    ) -> Result<Value> {
        let mut parts = blocks
            .into_iter()
            .map(output::prompt_part)
            .collect::<Result<Vec<_>>>()?;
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
        let mut body = json!({});
        if let Some((cmd, args)) = command {
            body["command"] = json!(cmd);
            body["arguments"] = json!(args);
            parts.retain(|p| p["type"] == "file");
            if !model.is_empty() {
                body["model"] = json!(model);
            }
        } else if !model.is_empty() {
            body["model"] = json!({"providerID":provider,"modelID":name});
        }
        body["parts"] = Value::Array(parts);
        if !mode.is_empty() {
            body["agent"] = json!(mode);
        }
        if !variant.is_empty() {
            body["variant"] = json!(variant);
        }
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
        let work = async {
            let events = self.events(stream);
            tokio::pin!(events);
            if command.is_some() {
                tokio::select! {
                    biased;
                    result = &mut submit => { result?; }
                    result = &mut events => return result,
                }
            }
            events.await
        };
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

    async fn events(&self, stream: reqwest::Response) -> Result<Value> {
        let reader = StreamReader::new(stream.bytes_stream().map_err(io::Error::other));
        let mut lines = FramedRead::new(reader, LinesCodec::new_with_max_length(64 * 1024 * 1024));
        let mut output = output::Output::new(self.cx, self.id, &self.cwd);
        let mut assistants = HashSet::new();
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
                if event["properties"]["sessionID"] == self.id {
                    break event;
                }
            };
            let p = &event["properties"];
            let info = &p["info"];
            let kind = text(&event["type"]);
            match kind {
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
                    assistants.insert(string(&info["id"])?.to_owned());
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
                "message.part.updated" if assistants.contains(text(&p["part"]["messageID"])) => {
                    output.part(&p["part"], false)?;
                }
                "message.part.delta"
                    if p["field"] == "text" && assistants.contains(text(&p["messageID"])) =>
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
                    self.notify(json!({"sessionUpdate": "plan", "entries": entries}))?;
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
                        interaction::permission(self.cx, self.id, p, &mut approval, self.cancel)
                            .await?;
                    self.server
                        .post(&path, &self.cwd, &json!({"reply": reply}))
                        .await?;
                }
                "question.asked" => {
                    let id = segment(string(&p["id"])?)?;
                    let (action, answer) =
                        interaction::question(self.cx, self.id, p, self.caps.form, self.cancel)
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
