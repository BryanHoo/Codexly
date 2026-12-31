use super::*;
use std::rc::Rc;
use tokio::sync::{mpsc, oneshot};

#[derive(Clone, Copy)]
pub(in crate::agents) enum Steering {
    Native,
    Extension,
    Antigravity,
}

pub(super) struct Capabilities {
    pub keep_detached: bool,
    pub load: bool,
    pub image: bool,
    pub steering: Option<Steering>,
    pub directories: bool,
}
// 能力与用量只属于当前原生连接。视图不持有 Updates 的事件发送端，关闭连接时队列才能排空。
#[derive(Default)]
pub(crate) struct SessionState {
    pub(crate) working: std::sync::atomic::AtomicBool,
    pub(super) mismatch: OnceLock<String>,
    pub(super) capabilities: OnceLock<Capabilities>,
    pub(super) retire: CancellationToken,
    pub(super) usage: std::sync::Mutex<Value>,
}
impl SessionState {
    fn steering(&self) -> Option<Steering> {
        self.capabilities.get()?.steering
    }

    pub(crate) fn can_load(&self) -> bool {
        self.capabilities.get().is_some_and(|caps| caps.load)
    }
}
type SharedState = std::sync::Arc<SessionState>;

pub(crate) fn context_usage(update: &Value) -> Option<Value> {
    let count = |v: &Value| v.as_u64().filter(|n| *n <= 9_007_199_254_740_991);
    let used = count(&update["used"])?;
    let size = count(&update["size"])?;
    Some(json!({"usedTokens":used,"contextWindow":(size>0).then_some(size)}))
}

pub(crate) const WARM_SESSIONS: usize = 8;

// URL 确认可能在回合结束后才完成。只在原连接内保存关联，外部编号不进入公开事件。
pub(crate) type OpenUrls =
    std::sync::Arc<std::sync::Mutex<std::collections::VecDeque<(String, Value)>>>;

pub(in crate::agents) enum SessionEvent {
    State(Value),
    UrlCompleted(Value),
    Notice(Value),
}

// 只保留当前会话每类通知的最新值。命令和时间可能先于 resume 响应到达，读取后仍需保留。
#[derive(Default)]
pub(in crate::agents) struct Updates {
    pub(in crate::agents) loading: bool,
    pub(in crate::agents) changed: watch::Sender<()>,
    pub(super) state: SharedState,
    pub opened: OpenUrls,
    pub(in crate::agents) events: Option<mpsc::Sender<SessionEvent>>,
    pub(in crate::agents) goal: goal::Goal,
    pub(in crate::agents) rewind: cursors::Rewind,
    pub(super) rewound: Option<watch::Sender<Value>>,
    pub config: settings::PendingConfig,
    pub(in crate::agents) observer: Option<snapshot::Observer>,
    pub agent_name: String,
    pub output: Option<mpsc::Sender<PromptEvent>>,
    pub(super) background: Option<mpsc::Sender<PromptEvent>>,
    pub(in crate::agents) prompted: bool,
    pub(super) has_children: bool,
    pub(in crate::agents) auto_approve: bool,
    commands: Option<Value>,
    updated_at: Option<Value>,
}

impl Updates {
    pub(super) fn set_commands(&mut self, commands: Value) {
        self.commands = Some(commands);
    }

    pub(in crate::agents) fn publish_activity(&self) {
        self.state.working.store(
            self.rewind.working || self.goal.active(),
            std::sync::atomic::Ordering::Relaxed,
        );
    }

    // new 返回前的公告按会话隔离暂存。仅接管已确认的会话，保留常驻连接的事件通道和能力。
    pub(in crate::agents) fn adopt_announcements(&mut self, early: Self) {
        self.config = early.config;
        self.commands = early.commands;
        self.updated_at = early.updated_at;
    }

    // 子任务回报时父级也可继续工作。仅在已登记子会话或目标自主运行时接收父级后台请求。
    pub(super) fn channel(&self) -> Option<mpsc::Sender<PromptEvent>> {
        if self.loading {
            return None;
        }
        // resume 从第一条公告起就是实时活动，不需要等用户在本连接再次发送。
        if self.output.is_none() && (self.has_children || self.goal.active()) {
            self.background.clone()
        } else {
            self.output.clone()
        }
    }

    pub(super) fn notify(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("usage_update") => {
                if let Some(usage) = context_usage(update)
                    && let Ok(mut current) = self.state.usage.lock()
                {
                    *current = usage;
                }
                return;
            }
            Some("config_option_update") => {
                let options = settings::ConfigUpdate::options(
                    &update["configOptions"],
                    self.observer.as_mut(),
                );
                if let Ok(mut config) = self.config.lock() {
                    *config = Some(options);
                }
            }
            // 已收到完整选项时，旧版模式不能覆盖尚未消费的快照。
            Some("current_mode_update") => {
                if let Ok(mut config) = self.config.lock()
                    && !matches!(*config, Some(settings::ConfigUpdate::Options(_)))
                {
                    *config = Some(settings::ConfigUpdate::Mode(
                        update["currentModeId"].clone(),
                    ));
                }
            }
            Some("available_commands_update") => {
                let Some(list) = preview::project_commands(&update["availableCommands"]) else {
                    return;
                };
                if self.commands.as_ref() == Some(&list) {
                    return;
                }
                self.commands = Some(list);
            }
            Some("session_info_update") => {
                let goal_changed = self.goal.notify(update);
                if goal_changed {
                    self.publish_activity();
                }
                // 应用标题由用户或应用生成，原生标题不参与同步。显式 null 表示清空时间。
                if let Some(value) = update.get("updatedAt") {
                    if value.is_null() {
                        self.updated_at = Some(Value::Null);
                    } else if let Some(text) = value.as_str() {
                        let units: Vec<_> = text.encode_utf16().take(16384).collect();
                        self.updated_at = Some(Value::String(String::from_utf16_lossy(&units)));
                    }
                } else if !goal_changed {
                    return;
                }
            }
            _ => return,
        }
        // 同一轮突发公告只唤醒一次命令循环。不能复用目标确认信号，避免普通配置更新确认目标操作。
        if self.goal.ready {
            self.changed.send_replace(());
        }
    }

    pub(in crate::agents) fn snapshot(&self, options: Value) -> Result<Value> {
        let mut state = json!({});
        state["configOptions"] = options;
        self.goal.snapshot(&mut state);
        if self.state.steering().is_some() {
            state["canSteer"] = json!(true);
        }
        if self.output.is_some() {
            state["foreground"] = json!("running");
        } else if self.prompted {
            state["foreground"] = json!("idle");
        }
        state["availableCommands"] = self.commands.clone().unwrap_or_else(|| json!([]));
        if let Some(time) = &self.updated_at {
            state["updatedAt"] = time.clone();
        }
        if serde_json::to_vec(&state).map_err(|_| FAILED)?.len() > 256 * 1024 {
            return Err(FAILED);
        }
        Ok(state)
    }
}

pub(in crate::agents) type SharedUpdates = std::sync::Arc<std::sync::Mutex<Updates>>;

// 聊天交互由请求所属的协议连接完成。任务层只负责身份、选项和一次性消费校验。
pub(crate) trait InteractionReply: Send {
    fn cancelled(&self) -> bool;
    fn respond(self: Box<Self>, value: Value) -> Result<()>;
    fn invalid(self: Box<Self>);
}

impl InteractionReply for agent_client_protocol::Responder<Value, agent_client_protocol::V1> {
    fn cancelled(&self) -> bool {
        self.cancellation().is_cancelled()
    }
    fn respond(self: Box<Self>, value: Value) -> Result<()> {
        (*self).respond(value).map_err(|_| FAILED)
    }
    fn invalid(self: Box<Self>) {
        let _ = self.respond_with_error(agent_client_protocol::Error::invalid_params());
    }
}

pub(crate) enum Interaction {
    Tool(bool),
    Form(String),
    Codex(Value),
}

pub(crate) enum PromptEvent {
    Update(Value),
    Failed(String),
    Child(std::sync::Arc<Value>, Value, bool),
    Flush,
    Interaction(
        Value,
        Option<std::sync::Arc<Value>>,
        Interaction,
        Box<dyn InteractionReply>,
    ),
    Withdraw,
    Interrupted,
}

pub(crate) struct Prompt {
    pub command: bool,
    pub blocks: Vec<Value>,
    pub output: mpsc::Sender<PromptEvent>,
    pub interrupt: CancellationToken,
}

impl Prompt {
    pub(crate) fn is_logout(&self, engine: &str) -> bool {
        engine == "codex"
            && self.command
            && self
                .blocks
                .first()
                .and_then(|v| v["text"].as_str())
                .is_some_and(|text| text.trim().eq_ignore_ascii_case("/logout"))
    }
}

pub(in crate::agents) enum SessionCommand {
    Goal(String),
    Rewind(cursors::Point),
    Steer(Steering, Vec<Value>),
    Prompt(Prompt),
    ReadState,
    Config {
        values: Option<Value>,
        include_state: bool,
    },
}

pub(in crate::agents) struct Request {
    pub command: SessionCommand,
    pub reply: oneshot::Sender<Result<Value>>,
}

#[derive(PartialEq, Clone)]
pub(super) struct Binding {
    pub route: Option<String>,
    pub revision: snapshot::Revision,
    pub project: String,
    pub task: String,
    pub engine: String,
    pub id: String,
    pub cwd: PathBuf,
    pub record: Value,
    pub saved: Value,
}

pub(crate) struct Live {
    forked: bool,
    pub background: Rc<crate::task::Background>,
    pub(super) state: SharedState,
    pub opened: OpenUrls,
    roots: Vec<PathBuf>,
    binding: Rc<Binding>,
    pub(super) confirmed: Option<Value>,
    requests: mpsc::Sender<Request>,
    stop: CancellationToken,
    done: oneshot::Receiver<()>,
}

pub(super) enum Startup {
    Create(Box<Initial>),
    Fork(Fork),
}

pub(super) struct Initial {
    pub overrides: [Option<Value>; 2],
    pub previous: Option<Value>,
    pub task: Value,
    pub change: Option<Value>,
    pub state: bool,
    pub cancel: CancellationToken,
    pub dir: PathBuf,
    pub key: String,
    pub reply: oneshot::Sender<Result<(Value, Value, Value)>>,
}

pub(in crate::agents) struct Opening<'a> {
    pub active_id: &'a mut String,
    pub observer: Option<snapshot::Observer>,
    pub stop: CancellationToken,
    pub updates: SharedUpdates,
    pub commands: mpsc::Receiver<Request>,
    pub reply: oneshot::Sender<Result<(Value, Value, Value)>>,
}

pub(crate) struct SessionJob {
    initial: Option<Startup>,
    background: Rc<crate::task::Background>,
    opened: OpenUrls,
    roots: Vec<PathBuf>,
    binding: Rc<Binding>,
    configuration: Option<Value>,
    dir: PathBuf,
    requests: mpsc::Receiver<Request>,
    stop: CancellationToken,
    done: oneshot::Sender<()>,
}

impl Live {
    pub(crate) fn retiring(&self) -> bool {
        self.state.retire.is_cancelled()
    }

    pub(crate) fn keep_detached(&self) -> bool {
        !self.retiring()
            && !self.stop.is_cancelled()
            && !self.requests.is_closed()
            && self
                .state
                .capabilities
                .get()
                .is_some_and(|c| self.forked || c.keep_detached)
    }

    pub(crate) fn supports_images(&self) -> bool {
        self.state.capabilities.get().is_some_and(|c| c.image)
    }

    fn supports_directories(&self) -> bool {
        self.state.capabilities.get().is_some_and(|c| c.directories)
    }

    pub(super) fn matches(
        &self,
        binding: &Binding,
        confirmed: &Option<Value>,
        roots: &[PathBuf],
    ) -> bool {
        !self.retiring()
            && !self.stop.is_cancelled()
            && !self.requests.is_closed()
            && (!self.supports_directories() || self.roots == roots)
            && self.binding.as_ref() == binding
            && &self.confirmed == confirmed
    }

    pub(super) async fn start(
        host: &Host,
        binding: Binding,
        roots: Vec<PathBuf>,
        confirmed: &Option<Value>,
        dir: PathBuf,
        initial: Option<Startup>,
        routed: Option<&str>,
    ) -> Option<Self> {
        // 新建与恢复共用容量限制。只回收已退订且无后台写入的连接，等待后再次检查名额。
        if host
            .agents
            .sessions
            .borrow()
            .iter()
            .filter(|(_, stop)| !stop.is_cancelled())
            .count()
            >= WARM_SESSIONS
        {
            host.views.reclaim_idle(host).await;
        }
        let mut sessions = host.agents.sessions.borrow_mut();
        sessions.retain(|(_, token)| !token.is_cancelled());
        // 等待回收旧连接期间，另一个回合可能刚刚超时并隔离了原生会话。
        if sessions.len() >= host.sessions.max_capacity()
            || host.agents.blocked(&binding.engine, &binding.id)
        {
            return None;
        }
        let forked = matches!(initial, Some(Startup::Fork(_)));
        let binding = Rc::new(binding);
        let stop = CancellationToken::new();
        let (tx, requests) = mpsc::channel(1);
        let (done, rx) = oneshot::channel();
        let opened = OpenUrls::default();
        let background = Rc::new(crate::task::Background::default());
        host.sessions
            .try_send(SessionJob {
                initial,
                background: background.clone(),
                opened: opened.clone(),
                roots: roots.clone(),
                // 进程池按旧供应商标识隔离。视图仍按原始配置和摘要判断能否继续复用此会话。
                binding: match routed {
                    None => binding.clone(),
                    Some(target) => Rc::new(Binding {
                        route: Some(target.to_owned()),
                        ..(*binding).clone()
                    }),
                },
                configuration: confirmed
                    .as_ref()
                    .and_then(|v| v.get("configuration"))
                    .cloned(),
                dir,
                requests,
                stop: stop.clone(),
                done,
            })
            .ok()?;
        sessions.push((binding.engine.clone(), stop.clone()));
        Some(Self {
            forked,
            state: background.state.clone(),
            background,
            opened,
            binding,
            roots,
            confirmed: confirmed.clone(),
            requests: tx,
            stop,
            done: rx,
        })
    }

    fn enqueue(&self, command: SessionCommand) -> Result<oneshot::Receiver<Result<Value>>> {
        let (reply, rx) = oneshot::channel();
        self.requests
            .try_send(Request { command, reply })
            .map_err(|_| FAILED)?;
        Ok(rx)
    }

    pub(crate) async fn request(
        &self,
        values: Option<&Value>,
        include_state: bool,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let command = match (values, include_state) {
            (None, true) => SessionCommand::ReadState,
            _ => SessionCommand::Config {
                values: values.cloned(),
                include_state,
            },
        };
        let rx = self.enqueue(command)?;
        tokio::select! {
            biased;
            _=cancel.cancelled()=>{ self.stop.cancel(); Err(FAILED) },
            result=rx=>result.map_err(|_|FAILED)?,
        }
    }

    pub(super) fn bind_fork(&mut self, id: &str) {
        Rc::make_mut(&mut self.binding).id = id.to_owned();
    }

    pub(crate) fn bind(&mut self, id: &str, confirmed: Value) {
        Rc::make_mut(&mut self.binding).id = id.to_owned();
        self.confirmed = Some(confirmed);
    }

    pub(crate) fn bound_to(&self, task: &Value) -> bool {
        !self.requests.is_closed()
            && task["provider"] == self.binding.engine
            && task["sessionId"] == self.binding.id
    }

    pub(crate) fn context_usage(&self) -> Option<Value> {
        Some(self.state.usage.lock().ok()?.clone())
    }

    pub(crate) fn supports_steering(&self) -> bool {
        self.state.steering().is_some()
    }

    pub(crate) async fn steer(&self, blocks: Vec<Value>) -> Option<bool> {
        self.confirm(SessionCommand::Steer(self.state.steering()?, blocks))
            .await
    }

    pub(crate) async fn rewind(&self, user: Option<String>, after: Option<String>) -> Option<bool> {
        self.confirm(SessionCommand::Rewind(cursors::Point { user, after }))
            .await
    }

    async fn confirm(&self, command: SessionCommand) -> Option<bool> {
        // 未入队可以确定未执行。入队后必须等回执，断连表示结果未知，不能重发。
        let Ok(rx) = self.enqueue(command) else {
            return Some(false);
        };
        rx.await.ok()?.ok()?.as_bool()
    }

    pub(crate) async fn control_goal(
        &self,
        action: &str,
        cancel: &CancellationToken,
    ) -> Option<Value> {
        if cancel.is_cancelled() {
            return None;
        }
        let rx = self.enqueue(SessionCommand::Goal(action.to_owned())).ok()?;
        tokio::select! {biased; _=cancel.cancelled()=>None,result=rx=>result.ok()?.ok()}
    }

    pub(crate) async fn session_state(&self, cancel: &CancellationToken) -> Option<Value> {
        // 关闭详情只撤销当前读取。常驻连接仍在执行回合，不使用配置请求的进程取消路径。
        let rx = self.enqueue(SessionCommand::ReadState).ok()?;
        tokio::select! {
            biased;
            _=cancel.cancelled()=>None,
            result=rx=>result.ok()?.ok(),
        }
    }

    // 入队后只等待独立回执，让同一连接仍可服务快照读取。
    pub(crate) fn prompt<'a>(
        &self,
        host: &'a Host,
        prompt: Prompt,
    ) -> impl Future<Output = Result<Value>> + use<'a> {
        use futures_util::future::Either;
        // 退出会回收所有旧身份的连接，不能让负责执行命令的线程等待自己的退出回执。
        if prompt.is_logout(&self.binding.engine) {
            let binding = self.binding.clone();
            return Either::Left(Box::pin(async move {
                let result = host
                    .agents
                    .identity_for(
                        host,
                        "agent.logout",
                        &json!({"engine":"codex"}),
                        &Value::Null,
                        prompt.interrupt.clone(),
                        Some(&binding),
                    )
                    .await;
                let page = match result {
                    Err(_) if prompt.interrupt.is_cancelled() => return Ok(json!("cancelled")),
                    other => other.map_err(|_| "退出 Codex 账号失败，请在设置中检查连接状态。")?,
                };
                let message = codex::items::message(
                    "agent_message_chunk",
                    &Uuid::new_v4().to_string(),
                    page.as_str().unwrap_or("已退出 Codex 账号。"),
                );
                prompt
                    .output
                    .send(PromptEvent::Update(message))
                    .await
                    .map_err(|_| FAILED)?;
                Ok(json!("end_turn"))
            }));
        }
        let sent = self.enqueue(SessionCommand::Prompt(prompt));
        Either::Right(async move {
            // 连接进程提前退出时，回执通道会直接关闭，来不及交付具体的 ACP 错误。
            let reply = sent.map_err(|_| "未能向智能体发送请求")?;
            reply
                .await
                .map_err(|_| "与智能体的连接已中断")?
                .map_err(|_| "未收到智能体的执行结果")
        })
    }

    // 正常发送和回合内追加消息都可能发生在路由变更之后。无法确认身份时禁止向原连接发送新内容。
    pub(crate) async fn verify_route(&self, host: &Host) -> Result<()> {
        if host
            .agents
            .source_at(&self.binding.engine, Some(&self.binding.cwd))
            .await?
            .2
            != self.binding.revision
        {
            return Err(FAILED);
        }
        Ok(())
    }

    pub(crate) async fn prepare_prompt(
        &mut self,
        host: &Host,
        key: &str,
        task: &Value,
        options: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        // 常驻连接可能跨越多次提交。再次发送前拒绝已被重定向的历史授权。
        if self.supports_directories() {
            settings::verified_roots(self.roots.clone()).await?;
        }
        self.verify_route(host).await?;
        let base = host.agents.dir.parent().ok_or(FAILED)?;
        let saved = settings::save_configuration(
            host,
            base,
            key,
            task,
            self.confirmed.clone(),
            settings::Save::Prompt(
                options,
                if self.supports_directories() {
                    &self.roots
                } else {
                    &[]
                },
            ),
            cancel,
        )
        .await?;
        self.confirmed = Some(saved);
        Ok(())
    }

    pub(crate) async fn close(slot: &mut Option<Self>) {
        if let Some(live) = slot.take() {
            // 先关命令通道，等待 session/close 和进程回收，最后才能交还缓存租约。
            drop(live.requests);
            let _ = live.done.await;
        }
    }
}

impl SessionJob {
    pub(crate) async fn run(self, host: &Host) {
        let (tx, mut events) = mpsc::channel(1);
        let (rewound, mut changes) = watch::channel(Value::Null);
        let (background, rx) = mpsc::channel(1);
        let binding = &self.binding;
        let (finished, completion) = oneshot::channel();
        let job = pool::Job {
            initial: self.initial,
            binding: binding.clone(),
            roots: self.roots,
            native_model: None,
            observer: snapshot::Observer::new(host, &binding.engine, binding.revision.key.clone()),
            values: self.configuration,
            updates: std::sync::Arc::new(std::sync::Mutex::new(Updates {
                state: self.background.state.clone(),
                opened: self.opened.clone(),
                background: Some(background),
                events: Some(tx),
                rewound: Some(rewound),
                ..Default::default()
            })),
            requests: self.requests,
            stop: self.stop.clone(),
            finished,
        };
        let process = async {
            if let Some(process) = pool::Process::attach(host, job).await {
                process.run(host).await;
            }
        };
        // SDK 回调跨线程，只交出已匹配的请求。连接结束时排空最后一条通知。
        let publish = async {
            while let Some(event) = events.recv().await {
                // 会话状态和通知可在没有前台回合时持续产生，同样要随宿主写端减速。
                host.wait_output().await;
                match event {
                    SessionEvent::UrlCompleted(mut view) => {
                        view["externalStatus"] = json!("completed");
                        host.pending_event(&binding.engine, "pending_request.resolved", &view);
                    }
                    SessionEvent::State(state) => {
                        let _=host.send(json!({"projectId":binding.project,"event":{"provider":binding.engine,"type":"acp.session.updated","taskId":binding.task,"payload":{"state":state}}}));
                    }
                    SessionEvent::Notice(update) => {
                        host.task_notice(&binding.project, &binding.task, &binding.engine, &update);
                    }
                }
            }
        };
        let children = self.background.run(
            host,
            (&binding.project, &binding.task, &binding.engine),
            &self.dir,
            self.opened,
            rx,
        );
        // 主动回退可能发生在前台写锁内。单独等待提交，不能阻塞 SDK 消费后续通知及 prompt 响应。
        let resync = async {
            while changes.changed().await.is_ok() {
                let anchor = changes.borrow_and_update().clone();
                crate::task::invalidate(host, &self.dir, &self.background, anchor).await;
                host.task_notice(
                    &binding.project,
                    &binding.task,
                    &binding.engine,
                    &json!({"title":"Agent 已回退，请重新加载任务","severity":"warning"}),
                );
            }
        };
        let session = async {
            let _finished = self.stop.drop_guard();
            let _ = tokio::join!(completion, publish, children, resync);
            if self
                .background
                .state
                .capabilities
                .get()
                .is_some_and(|c| !c.load)
            {
                crate::task::update_policy(self.dir.clone(), false).await;
            }
            let _ = self.done.send(());
            host.views.detached.notify_one();
        };
        // 首个任务驱动 SDK，但它的关闭回执不依赖其余任务退出。
        tokio::join!(session, process);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codefree_steering_requires_the_builtin_adapter_and_explicit_support() {
        for (engine, meta) in [
            (CODEFREE, json!({"codexly.dev/codefree":1})),
            (
                CODEFREE,
                json!({"codexly.dev/codefree":1,"steering":{"supported":false}}),
            ),
            (CODEFREE, json!({"steering":{"supported":true}})),
            (
                "acp-custom",
                json!({"codexly.dev/codefree":1,"steering":{"supported":true}}),
            ),
        ] {
            let init = serde_json::from_value(json!({
                "protocolVersion":1, "agentInfo":{"name":"CodeFree O","version":"0.1.6"},
                "agentCapabilities":{}, "_meta":meta
            }))
            .unwrap();
            assert!(steering(&init, engine).is_none());
        }
    }

    #[test]
    fn antigravity_steering_requires_the_builtin_engine_and_a_supported_release() {
        let engine = "acp-antigravity-acp";
        let name = "Antigravity ACP Server";
        for (provider, agent, version, enabled) in [
            (engine, name, "1.5.0", true),
            (engine, name, "1.4.9", false),
            (engine, name, "1.6.4-beta", false),
            (engine, "unknown", "1.6.4", false),
            ("acp-custom", name, "1.6.4", false),
        ] {
            let init = serde_json::from_value(json!({
                "protocolVersion":1, "agentInfo":{"name":agent,"version":version},
                "agentCapabilities":{}, "_meta":{"steering":{"supported":true}}
            }))
            .unwrap();
            let updates = SharedUpdates::default();
            initialize_session(&init, provider, &updates, false).unwrap();
            let state = updates.lock().unwrap().snapshot(json!([])).unwrap();
            assert_eq!(
                state["canSteer"] == true,
                enabled,
                "{provider} {agent} {version}"
            );
        }
    }

    #[test]
    fn session_state_replaces_commands_clears_time_and_limits_total_bytes() {
        let mut updates = Updates::default();
        updates
            .notify(&json!({"sessionUpdate":"session_info_update","updatedAt":"🙂".repeat(8193)}));
        let state = updates.snapshot(json!([])).unwrap();
        assert_eq!(state["updatedAt"], "🙂".repeat(8192));
        updates.notify(&json!({"sessionUpdate":"session_info_update","updatedAt":null}));
        updates.notify(&json!({"sessionUpdate":"available_commands_update","availableCommands":[{"name":"review","description":"test"}]}));
        let options = json!([{"id":"model","name":"x".repeat(256 * 1024 - 100)}]);
        assert!(updates.snapshot(options.clone()).is_err());
        updates
            .notify(&json!({"sessionUpdate":"available_commands_update","availableCommands":[]}));
        let state = updates.snapshot(options).unwrap();
        assert_eq!(state.get("updatedAt"), Some(&Value::Null));
        assert_eq!(state["availableCommands"], json!([]));
    }
}
