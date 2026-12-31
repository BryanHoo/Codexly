use super::*;
use crate::agents::settings::app_server as options;

fn setup(
    updates: &SharedUpdates,
    observer: Option<snapshot::Observer>,
    commands: Value,
) -> Result<()> {
    let mut u = updates.lock().map_err(|_| FAILED)?;
    u.agent_name = "Codex".to_owned();
    u.rewind.load = true;
    u.goal.ready = true;
    u.observer = observer;
    u.set_commands(commands);
    u.state
        .capabilities
        .set(live::Capabilities {
            load: true,
            keep_detached: true,
            image: true,
            directories: true,
            steering: Some(live::Steering::Native),
        })
        .map_err(|_| FAILED)
}

impl Server {
    pub(super) fn params(&self, cwd: &Path, roots: Vec<PathBuf>) -> Value {
        #[cfg(windows)]
        let cwd = dunce::simplified(cwd);
        let mut dirs = vec![cwd.to_owned()];
        dirs.extend(roots);
        json!({"cwd":cwd,"runtimeWorkspaceRoots":dirs,"config":self.config,"modelProvider":self.provider})
    }

    pub(super) async fn create(
        &self,
        mut req: settings::Creation<'_>,
        saved: &Value,
    ) -> Result<Value> {
        let mut state = options::open(&self.client, req.cwd).await?;
        state
            .restore_options(
                Some(saved),
                req.overrides,
                req.previous.and_then(|p| p.get("configuration")),
                None,
            )
            .await?;
        if let Some(change) = req.change {
            state.change(change).await?
        }
        let values = state.values()?;
        let (intent, roots) = req.begin(saved).await?;
        let mut params = self.params(req.cwd, roots);
        params["allowProviderModelFallback"] = json!(false);
        params["model"] = values["model"].clone();
        options::permissions(&mut params, &values["mode"])?;
        let response = timeout(
            Duration::from_secs(30),
            self.client.call("thread/start", params),
        )
        .await
        .map_err(|_| FAILED)??;
        if let Some(e) = response.get("error") {
            // 仅请求或参数被拒绝、服务端明确未接收时撤销意图，超时与进程异常继续阻止重复建会话。
            if matches!(e["code"].as_i64(), Some(-32602 | -32600 | -32001)) {
                req.rejected(intent).await?;
            }
            return Err(FAILED);
        }
        let opened = &response["result"];
        let thread = id(&opened["thread"]["id"])?;
        let updates = req.register(thread)?;
        let inbox = self.router.attach(thread)?;
        req.commit(intent, thread).await?;
        if opened["model"] != values["model"] || values["mode"] != options::permission_mode(opened)?
        {
            return Err(FAILED);
        }
        state.sync(&self.client, thread, false).await?;
        let observer = req.live.as_mut().and_then(|l| l.observer.take());
        setup(
            &updates,
            observer,
            options::commands(&self.client, req.cwd).await,
        )?;
        let mut session = Thread {
            server: self,
            inbox,
            autonomous: None,
            family: Default::default(),
            state,
            updates,
        };
        session
            .updates
            .lock()
            .map_err(|_| FAILED)?
            .goal
            .set_native(thread, &Value::Null)?;
        let page = session.snapshot(req.include_state)?;
        if let Some(live) = req.live {
            let (task, pending) = req.bound.take().ok_or(FAILED)?;
            live.reply
                .send(Ok((page, task, pending)))
                .map_err(|_| FAILED)?;
            tokio::select! {
                biased;
                _=live.stop.cancelled()=>Err(FAILED),
                result=session.serve(live.commands)=>result,
            }
        } else {
            Ok(page)
        }
    }

    pub(super) async fn resume(&self, mut req: settings::Resume<'_>) -> Result<Value> {
        let mut params = self.params(req.cwd, settings::verified_roots(req.roots).await?);
        params["threadId"] = json!(req.id);
        params["excludeTurns"] = json!(true);
        // 原生恢复默认会重新读取全局权限。必须在恢复前指定会话权限，避免自主回合先按更宽的权限执行。
        let mode = req
            .values
            .and_then(|v| v.get("mode"))
            .cloned()
            .unwrap_or_else(|| json!("read-only"));
        options::permissions(&mut params, &mode)?;
        let inbox = self.router.attach(req.id)?;
        let frame = timeout(
            Duration::from_secs(60),
            self.client.call("thread/resume", params),
        )
        .await
        .map_err(|_| FAILED)??;
        if let Some(error) = frame.get("error") {
            let reason = restore_error(error, req.id, req.mismatch);
            if let Some((_, requests)) = &mut req.live
                && let Ok(first) = requests.try_recv()
            {
                let _ = first.reply.send(Err(reason));
            }
            return Err(reason);
        }
        let opened = &frame["result"];
        if opened["thread"]["id"] != req.id {
            return Err(FAILED);
        }
        let mut state = options::open(&self.client, req.cwd).await?;
        state.adopt(opened).await?;
        let before = state.values()?;
        if before["mode"] != mode {
            return Err(FAILED);
        }
        state
            .restore_options(req.frozen, req.overrides, req.values, None)
            .await?;
        if let Some(change) = req.change {
            state.change(change).await?
        }
        let values = state.values()?;
        if values != before {
            state
                .sync(&self.client, req.id, before["mode"] != values["mode"])
                .await?;
        }
        let mut session = self
            .attached(inbox, state, req.updates, req.observer, req.cwd)
            .await?;
        if let Some((_, commands)) = req.live {
            session.serve(commands).await
        } else {
            session.snapshot(req.include_state)
        }
    }

    pub(super) async fn attached(
        &self,
        inbox: Inbox,
        state: settings::Session<'static>,
        updates: SharedUpdates,
        observer: Option<snapshot::Observer>,
        cwd: &Path,
    ) -> Result<Thread<'_>> {
        setup(
            &updates,
            observer,
            options::commands(&self.client, cwd).await,
        )?;
        let session = Thread {
            server: self,
            inbox,
            autonomous: None,
            family: Default::default(),
            state,
            updates,
        };
        // 所有设置探测均兼容关闭 goals 的 CLI，只有有效快照才对外展示操作。
        if let Ok(result) = self
            .client
            .request("thread/goal/get", json!({"threadId":session.inbox.id}))
            .await
            && let Some(raw) = result.get("goal")
        {
            let mut state = session.updates.lock().map_err(|_| FAILED)?;
            state.goal.set_native(&session.inbox.id, raw)?;
            state.publish_activity();
        }
        Ok(session)
    }
}

// CLI 旧格式只在首行返回诊断。完整匹配两种已知格式，禁止从普通错误的附加说明提取路由。
fn legacy_provider(detail: &str) -> Option<&str> {
    let line = detail.lines().next()?;
    let line = line
        .strip_prefix("failed to load configuration: ")
        .unwrap_or(line);
    if let Some(rest) = line.strip_prefix("Cannot change this thread's model provider from `") {
        let (old, new) = rest.strip_suffix("` on resume.")?.split_once("` to `")?;
        return (!new.is_empty() && !new.contains('`')).then_some(old);
    }
    let quoted = line
        .strip_prefix("This chat uses model provider ")?
        .split_once(", which is no longer configured.")?
        .0;
    quoted
        .strip_prefix('“')
        .and_then(|s| s.strip_suffix('”'))
        .or_else(|| quoted.strip_prefix('"')?.strip_suffix('"'))
}

fn restore_error(error: &Value, thread: &str, mismatch: &OnceLock<String>) -> &'static str {
    let message = error["message"].as_str().unwrap_or_default();
    let data = &error["data"];
    if error["code"] == -32600 {
        let provider = match data["type"].as_str() {
            Some("modelProviderMismatch" | "modelProviderNotConfigured") => {
                data["modelProvider"].as_str()
            }
            None if data.get("reason").is_none() => legacy_provider(message),
            _ => None,
        };
        if let Some(target) = provider.filter(|s| !s.is_empty() && s.chars().count() <= 128)
            && data.get("threadId").is_none_or(|v| v == thread)
        {
            let _ = mismatch.set(target.to_owned());
        }
    }
    app_server::thread_error(error, thread)
}

impl Thread<'_> {
    pub(super) fn snapshot(&self, full: bool) -> Result<Value> {
        let mut updates = self.updates.lock().map_err(|_| FAILED)?;
        if let Some(observer) = &mut updates.observer {
            observer.observe(&self.state.options, false)
        }
        let options = Value::Array(self.state.options.clone());
        if full {
            updates.snapshot(options)
        } else {
            Ok(options)
        }
    }

    pub(super) async fn publish(&self) -> Result<()> {
        let state = self.snapshot(true)?;
        let tx = self
            .updates
            .lock()
            .map_err(|_| FAILED)?
            .events
            .clone()
            .ok_or(FAILED)?;
        tx.send(live::SessionEvent::State(state))
            .await
            .map_err(|_| FAILED)
    }

    pub(super) async fn configure(&mut self, values: Option<Value>, full: bool) -> Result<Value> {
        if let Some(values) = values {
            let previous = self.state.options.clone();
            let change = async {
                self.state.apply(&values, None).await?;
                self.state
                    .sync(
                        &self.server.client,
                        &self.inbox.id,
                        values.get("mode").is_some(),
                    )
                    .await
            }
            .await;
            if change.is_err() {
                self.state.options = previous;
                return Err(FAILED);
            }
            self.publish().await?;
        }
        self.snapshot(full)
    }

    pub(super) async fn serve(&mut self, mut commands: mpsc::Receiver<Request>) -> Result<Value> {
        loop {
            let request = tokio::select! {
                frame=self.inbox.events.recv()=>{
                    let msg=frame.ok_or(FAILED)?.message;
                    self.idle(&msg).await?;
                    continue
                }
                cmd=commands.recv()=>match cmd{Some(cmd)=>cmd,None=>break},
            };
            let reading = matches!(request.command, SessionCommand::ReadState);
            let result = match request.command {
                SessionCommand::ReadState => self.snapshot(true),
                SessionCommand::Config {
                    values,
                    include_state,
                } => self.configure(values, include_state).await,
                SessionCommand::Steer(..) => Ok(Value::Bool(false)),
                SessionCommand::Rewind(point) => self.rewind(point).await,
                SessionCommand::Goal(action) => {
                    let result = self.goal(&action, None).await;
                    let _ = request.reply.send(result);
                    continue;
                }
                SessionCommand::Prompt(prompt) => self.prompt(prompt, &mut commands).await,
            };
            let failed = result.is_err();
            if (request.reply.send(result).is_err() && !reading) || failed {
                break;
            }
        }
        self.inbox.close(&self.server.client).await?;
        Ok(Value::Null)
    }
}
