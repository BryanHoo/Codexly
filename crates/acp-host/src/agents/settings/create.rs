use super::*;

pub(in crate::agents) struct Creation<'a> {
    pub overrides: [Option<&'a Value>; 2],
    pub live: Option<Box<connection::live::Opening<'a>>>,
    pub roots: Vec<PathBuf>,
    pub host: &'a Host,
    pub task: &'a Value,
    pub previous: Option<&'a Value>,
    pub cwd: &'a Path,
    pub dir: &'a Path,
    pub key: &'a str,
    pub cancel: &'a CancellationToken,
    pub change: Option<&'a Value>,
    pub include_state: bool,
    pub routes: connection::pool::Routes,
    pub bound: &'a mut Option<(Value, Value)>,
}

impl Creation<'_> {
    // 初始化锁由调用方持有。每次发布都比较完整旧值，防止覆盖意外出现的绑定。
    async fn publish(&self, previous: Option<Value>, next: Option<Value>) -> Result<()> {
        let dir = self.dir.to_owned();
        let key = self.key.to_owned();
        spawn_blocking(move || {
            if records::read_limited(&dir, &key, INITIALIZATION_LIMIT).map_err(|_| FAILED)?
                != previous
            {
                return Err(FAILED);
            }
            if let Some(next) = next {
                providers::publish_limited(&dir, &key, &next, INITIALIZATION_LIMIT)
            } else {
                fs::remove_file(dir.join(format!("{key}.json"))).map_err(|_| FAILED)
            }
        })
        .await
        .map_err(|_| FAILED)?
    }

    pub(in crate::agents) async fn begin(&self, saved: &Value) -> Result<(Value, Vec<PathBuf>)> {
        let task = self.task;
        if self
            .host
            .call("task.read", json!({"id":task["id"]}))
            .await
            .as_ref()
            != Some(task)
            || self.cancel.is_cancelled()
        {
            return Err(FAILED);
        }
        // 在原生调用前冻结设置。若进程在收到 ID 前退出，creating 会阻止重试误建第二个会话。
        let mut intent = if let Some(previous) = self.previous {
            if previous["sessionId"] != task["sessionId"]
                || previous["firstPromptUnsent"] != true
                || task["provider"] != "codex"
                || task["status"] != "idle"
            {
                return Err(FAILED);
            }
            let mut intent = previous.clone();
            intent["replacesSessionId"] = task["sessionId"].clone();
            intent
        } else {
            let mut intent = json!({
                "version": 1, "taskId": task["id"], "provider": task["provider"],
                "projectId": task["projectId"], "cwd": task["cwd"], "settings": saved
            });
            if task["provider"] == "codex" {
                intent["firstPromptUnsent"] = json!(true);
            }
            intent
        };
        intent["phase"] = json!("creating");
        let roots = verified_roots(self.roots.clone()).await?;
        if !roots.is_empty() {
            intent["additionalDirectories"] = json!(roots);
        }
        self.publish(self.previous.cloned(), Some(intent.clone()))
            .await?;
        if self.cancel.is_cancelled() {
            self.publish(Some(intent), self.previous.cloned()).await?;
            return Err(FAILED);
        }
        Ok((intent, roots))
    }

    pub(in crate::agents) async fn rejected(&self, intent: Value) -> Result<()> {
        self.publish(Some(intent), self.previous.cloned()).await
    }

    pub(in crate::agents) fn register(
        &mut self,
        name: &str,
    ) -> Result<connection::live::SharedUpdates> {
        if name.is_empty() || name.len() > 1024 || self.task["sessionId"] == name {
            return Err(FAILED);
        }
        // new 的 ID 在响应前未知。先核对整个进程内的归属再落盘，重复 ID 绝不能
        // 绑定给第二个任务，也不能向它发送 close（会误关原任务）。
        let updates = self
            .live
            .as_ref()
            .map(|live| live.updates.clone())
            .unwrap_or_default();
        self.routes.open(name, &updates)?;
        if let Some(live) = &mut self.live {
            *live.active_id = name.to_owned();
        }
        Ok(updates)
    }

    pub(in crate::agents) async fn commit(&mut self, intent: Value, name: &str) -> Result<()> {
        let task = self.task;
        // 取消后迟到的原生会话可能已经进入 Agent 历史。先登记后台身份，再允许任务重新创建。
        if self.cancel.is_cancelled() {
            self.host
                .call(
                    "acp.session.background",
                    json!({"engine":task["provider"],"sessionId":name}),
                )
                .await
                .ok_or(FAILED)?;
            self.rejected(intent).await?;
            return Err(FAILED);
        }
        let mut pending = intent.clone();
        pending["phase"] = json!("pending");
        pending["sessionId"] = json!(name);
        self.publish(Some(intent), Some(pending.clone())).await?;
        let task = bind(self.host, task, &pending, self.cancel).await?;
        *self.bound = Some((task, pending));
        Ok(())
    }
}

pub(in crate::agents) async fn create(
    cx: &ConnectionTo<Agent>,
    mut req: Creation<'_>,
    saved: &Value,
    native_model: Option<&str>,
    codefree: bool,
    close: bool,
    agy: bool,
) -> Result<Value> {
    let (intent, roots) = req.begin(saved).await?;
    #[cfg(windows)]
    let cwd = dunce::simplified(req.cwd);
    #[cfg(not(windows))]
    let cwd = req.cwd;
    let session = timeout(
        Duration::from_secs(30),
        cx.send_request(NewSessionRequest::new(cwd).additional_directories(roots))
            .block_task(),
    )
    .await
    .map_err(|_| FAILED)?;
    // 认证拒绝是明确的未执行结果。只回滚本次意图，保留重绑前的记录。
    // 超时、断连和其他错误无法排除原生会话已落盘，仍用 creating 阻止重复创建。
    if matches!(&session, Err(error) if error.code == agent_client_protocol::ErrorCode::AUTH_REQUIRED)
    {
        req.rejected(intent).await?;
        return Err(FAILED);
    }
    let session = session.map_err(|_| FAILED)?;
    let id = session.session_id;
    let name: &str = id.0.as_ref();
    let updates = req.register(name)?;
    let result = async {
        req.commit(intent, name).await?;
        let config = updates.lock().map_err(|_| FAILED)?.config.clone();
        let mut state = Session::open(
            cx,
            id.clone(),
            session.config_options,
            session.modes,
            codefree,
            agy,
            Some(config),
        )?;
        state
            .restore_options(
                Some(saved),
                req.overrides,
                req.previous.and_then(|p| p.get("configuration")),
                native_model,
            )
            .await?;
        if let Some(change) = req.change {
            state.change(change).await?;
        }
        state.apply_pending()?;
        let mut options = Value::Array(state.options.clone());
        if req.include_state {
            options = updates.lock().map_err(|_| FAILED)?.snapshot(options)?;
        }
        Result::Ok((options, state))
    };
    // 取消、配置失败及常驻命令循环退出都必须走下方的 session/close。
    let opened = timeout(Duration::from_secs(60), result).await;
    drop(updates);
    let failed_open = req.live.is_some() && !matches!(opened, Ok(Ok(_)));
    let result = async {
        let (options, state) = opened.map_err(|_| FAILED)??;
        if let Some(live) = req.live {
            let (task, pending) = req.bound.take().ok_or(FAILED)?;
            live.reply
                .send(Ok((options, task, pending)))
                .map_err(|_| FAILED)?;
            tokio::select! {
                biased;
                _ = live.stop.cancelled() => Err(FAILED),
                result = serve(state, live.updates, live.observer, Some(live.commands), false) => result,
            }
        } else {
            Ok(options)
        }
    }
    .await;
    if close {
        connection::close_session(cx, id).await?;
        // 新建失败已通过首发通道返回。未进入命令循环且已确认关闭时，其他会话仍可继续使用进程。
        if failed_open {
            return Ok(Value::Null);
        }
    }
    result
}
