use super::*;
use connection::live::Updates;

pub(in crate::agents) struct Creation<'a> {
    pub overrides: [Option<&'a Value>; 2],
    pub dedicated: Option<Box<connection::live::Dedicated>>,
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
    pub updates: std::sync::Arc<std::sync::Mutex<HashMap<String, Updates>>>,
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
}

pub(in crate::agents) async fn create(
    cx: &ConnectionTo<Agent>,
    req: Creation<'_>,
    saved: &Value,
    native_model: Option<&str>,
    codefree: bool,
    close: bool,
    agy: bool,
) -> Result<Value> {
    let task = req.task;
    if req
        .host
        .call("task.read", json!({"id":task["id"]}))
        .await
        .as_ref()
        != Some(task)
        || req.cancel.is_cancelled()
    {
        return Err(FAILED);
    }
    // 在原生调用前冻结设置。若进程在收到 ID 前退出，creating 会阻止重试误建第二个会话。
    let mut intent = if let Some(previous) = req.previous {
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
    let roots = verified_roots(req.roots.clone()).await?;
    if !roots.is_empty() {
        intent["additionalDirectories"] = json!(roots);
    }
    req.publish(req.previous.cloned(), Some(intent.clone()))
        .await?;
    if req.cancel.is_cancelled() {
        req.publish(Some(intent), req.previous.cloned()).await?;
        return Err(FAILED);
    }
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
        req.publish(Some(intent), req.previous.cloned()).await?;
        return Err(FAILED);
    }
    let session = session.map_err(|_| FAILED)?;
    let id = session.session_id;
    let name: &str = id.0.as_ref();
    if name.is_empty() || name.len() > 1024 || task["sessionId"] == name {
        return Err(FAILED);
    }
    let result = async {
        // 取消后迟到的原生会话可能已经进入 Agent 历史。先登记后台身份，再允许任务重新创建。
        if req.cancel.is_cancelled() {
            req.host
                .call(
                    "acp.session.background",
                    json!({"engine":task["provider"],"sessionId":name}),
                )
                .await
                .ok_or(FAILED)?;
            req.publish(Some(intent), req.previous.cloned()).await?;
            return Err(FAILED);
        }
        let mut pending = intent.clone();
        pending["phase"] = json!("pending");
        pending["sessionId"] = json!(name);
        req.publish(Some(intent), Some(pending.clone())).await?;
        let task = bind(req.host, task, &pending, req.cancel).await?;
        *req.bound = Some((task, pending));
        let mut state = Session::open(
            cx,
            id.clone(),
            session.config_options,
            session.modes,
            codefree,
            agy,
        )?;
        // 先消费创建期间的旧快照，再切换模型。否则早到的选项会覆盖稍后确认的默认值。
        let early = req
            .updates
            .lock()
            .map_err(|_| FAILED)?
            .get_mut(name)
            .and_then(|updates| updates.config.take());
        if let Some(update) = early {
            state.update(update)?;
        }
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
        let mut updates = req
            .updates
            .lock()
            .map_err(|_| FAILED)?
            .remove(name)
            .unwrap_or_default();
        if let Some(update) = updates.config.take() {
            state.update(update)?;
        }
        if let Some(live) = &req.dedicated {
            live.updates
                .lock()
                .map_err(|_| FAILED)?
                .adopt_announcements(&updates);
            if !live.routes.insert(name, &live.updates) {
                return Err(FAILED);
            }
        }
        let options = Value::Array(state.options.clone());
        if req.include_state {
            Ok((updates.snapshot(options)?, state))
        } else {
            Ok((options, state))
        }
    };
    // 取消、配置失败及常驻命令循环退出都必须走下方的 session/close。
    let opened = timeout(Duration::from_secs(60), result).await;
    let result = async {
        let (options, state) = opened.map_err(|_| FAILED)??;
        if let Some(live) = req.dedicated {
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
        timeout(
            Duration::from_secs(10),
            cx.send_request(CloseSessionRequest::new(id)).block_task(),
        )
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    }
    result
}
