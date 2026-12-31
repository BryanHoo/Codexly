pub(super) mod direct;
use super::*;
use futures_util::{StreamExt, stream::FuturesUnordered};
use live::Startup;
use std::{
    rc::Rc,
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::{mpsc, oneshot};

type Tree = Arc<Mutex<children::Children>>;
type Route = (Weak<Mutex<live::Updates>>, Tree);

// 根会话和子会话共用进程内的 ID 空间。关闭后只保留 ID，拒绝旧通知重挂到新会话。
#[derive(Default)]
struct Table {
    roots: HashMap<Arc<str>, Option<Route>>,
    children: HashMap<String, Arc<str>>,
    opening: HashMap<String, live::Updates>,
}

#[derive(Clone, Default)]
pub(in crate::agents) struct Routes(Arc<Mutex<Table>>);

impl Routes {
    pub(super) fn insert(&self, id: &str, updates: &live::SharedUpdates) -> bool {
        self.register(id, Some(updates), false).is_ok()
    }

    pub(in crate::agents) fn open(&self, id: &str, updates: &live::SharedUpdates) -> Result<()> {
        self.register(id, Some(updates), true)
    }

    fn register(&self, id: &str, updates: Option<&live::SharedUpdates>, adopt: bool) -> Result<()> {
        let mut table = self.0.lock().map_err(|_| FAILED)?;
        if id.trim().is_empty()
            || id.len() > 1024
            || table.roots.contains_key(id)
            || table.children.contains_key(id)
        {
            return Err(FAILED);
        }
        // 登记与接管公告共用一把锁。预览也消费自己的暂存项，避免连续刷新挤掉新建会话的公告。
        let early = table.opening.remove(id);
        if adopt && let (Some(early), Some(shared)) = (early, updates) {
            shared
                .lock()
                .map_err(|_| FAILED)?
                .adopt_announcements(early);
        }
        let route = updates.map(|state| (Arc::downgrade(state), Tree::default()));
        table.roots.insert(Arc::from(id), route);
        Ok(())
    }

    pub(super) fn lookup(&self, id: &str) -> Option<(Arc<str>, live::SharedUpdates, Tree)> {
        self.incoming(id, None)
    }

    pub(super) fn incoming(
        &self,
        id: &str,
        early: Option<&Value>,
    ) -> Option<(Arc<str>, live::SharedUpdates, Tree)> {
        let mut table = self.0.lock().ok()?;
        let root = table.children.get(id).map_or(id, AsRef::as_ref);
        if let Some((root, route)) = table.roots.get_key_value(root) {
            let (state, tree) = route.as_ref()?;
            return Some((root.clone(), state.upgrade()?, tree.clone()));
        }
        // new/fork 响应前只保留初始化公告。未知会话正文不能挤占名额，已关闭的 ID 也不能重挂。
        if let Some(update) = early
            && !id.is_empty()
            && id.len() <= 1024
            && matches!(
                update["sessionUpdate"].as_str(),
                Some(
                    "available_commands_update"
                        | "config_option_update"
                        | "current_mode_update"
                        | "session_info_update"
                )
            )
            && (table.opening.len() < codexly_service::acp_transport::MAX_REQUESTS
                || table.opening.contains_key(id))
            && serde_json::to_vec(update).is_ok_and(|v| v.len() <= 256 * 1024)
        {
            table
                .opening
                .entry(id.to_owned())
                .or_default()
                .notify(update);
        }
        None
    }

    pub(super) fn active(&self) -> Vec<(Arc<str>, live::SharedUpdates)> {
        self.0
            .lock()
            .map(|table| {
                table
                    .roots
                    .iter()
                    .filter_map(|(id, route)| Some((id.clone(), route.as_ref()?.0.upgrade()?)))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(super) fn completion(
        &self,
        params: &Value,
    ) -> Option<(mpsc::Sender<live::SessionEvent>, Value)> {
        let id = params["elicitationId"].as_str()?;
        // 旧 Agent 可能省略 sessionId。同名请求归属不明确时，不能替任意任务确认。
        let mut matched = None;
        for (root, state) in self.active() {
            let state = state.lock().ok()?;
            let opened = state.opened.lock().ok()?;
            for (index, (key, view)) in opened.iter().enumerate() {
                let owner = view["acpSubagent"]["sessionId"].as_str().unwrap_or(&root);
                if key == id && params.get("sessionId").is_none_or(|v| v == owner) {
                    if matched.is_some() {
                        return None;
                    }
                    matched = Some((
                        state.events.clone()?,
                        state.opened.clone(),
                        index,
                        view.clone(),
                    ));
                }
            }
        }
        let (tx, opened, index, view) = matched?;
        let mut pending = opened.lock().ok()?;
        let (key, current) = pending.get(index)?;
        if key != id || *current != view {
            return None;
        }
        Some((tx, pending.remove(index)?.1))
    }

    // 验证归属和登记子节点不可分开，避免两个父会话同时认领同一个子会话。
    pub(super) fn child(
        &self,
        tree: &Tree,
        root: &str,
        parent: &str,
        update: &Value,
    ) -> Option<Arc<Value>> {
        let id = match update["sessionUpdate"].as_str() {
            Some("subagent_update") => update["sessionId"].as_str()?,
            Some("subagent_spawned" | "subagent_state_update") => {
                update["subagentSessionId"].as_str()?
            }
            _ => return tree.lock().ok()?.route(root, parent, update),
        };
        let mut table = self.0.lock().ok()?;
        if table.roots.contains_key(id)
            || table
                .children
                .get(id)
                .is_some_and(|old| old.as_ref() != root)
        {
            return None;
        }
        let result = tree.lock().ok()?.route(root, parent, update)?;
        if let Some((owner, _)) = table.roots.get_key_value(root) {
            let owner = owner.clone();
            table.children.entry(id.to_owned()).or_insert(owner);
        }
        Some(result)
    }

    fn finish(&self, id: &str) {
        if let Ok(mut table) = self.0.lock()
            && let Some(route) = table.roots.get_mut(id)
        {
            *route = None;
        }
    }
}

pub(super) struct Job {
    pub initial: Option<Startup>,
    pub binding: Rc<live::Binding>,
    pub roots: Vec<PathBuf>,
    pub native_model: Option<String>,
    pub updates: live::SharedUpdates,
    pub values: Option<Value>,
    pub observer: Option<snapshot::Observer>,
    pub requests: mpsc::Receiver<live::Request>,
    pub stop: CancellationToken,
    pub finished: oneshot::Sender<()>,
}

impl Job {
    fn cancel(&self) -> &CancellationToken {
        match &self.initial {
            Some(Startup::Create(initial)) => &initial.cancel,
            Some(Startup::Fork(fork)) if self.binding.engine == "codex" || fork.point.is_some() => {
                &fork.cancel
            }
            _ => &self.stop,
        }
    }

    fn fail(mut self, error: &'static str) {
        if let Some(Startup::Create(initial)) = self.initial {
            let _ = initial.reply.send(Err(error));
        } else if let Ok(first) = self.requests.try_recv() {
            let _ = first.reply.send(Err(error));
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Scope {
    // 未验证的适配器仅延续原有的同项目恢复和末尾分支复用。
    Resume,
    Workspace,
    Agent,
}

// 跨项目共享依赖适配器为每个线程单独传入 cwd。升级后须重新验证目录、审批和取消隔离。
const SHARED_CODEX: &str = "2.18.0";
const WORKSPACE_AGY: &str = "1.6.4";

fn shared_codefree(init: &InitializeResponse) -> bool {
    init.agent_info.as_ref().is_some_and(|i| {
        i.name == "CodeFree O"
            && metadata(CODEFREE).is_some_and(|entry| entry["version"] == i.version)
    }) && init.meta.as_ref().is_some_and(|meta| {
        meta.get("codexly.dev/cliVersion").and_then(Value::as_str) == Some("1.13.0")
    }) && init
        .agent_capabilities
        .session_capabilities
        .additional_directories
        .is_some()
}

impl live::Binding {
    // 仅给可识别的 ACP 启动器换工作目录。相对路径、自定义包装器和
    // 恢复历史供应商使用的隔离 HOME 都必须保留原有的启动语义。
    fn neutral(&self) -> bool {
        let Some(command) = self.record["command"].as_str().map(Path::new) else {
            return false;
        };
        if self.route.is_some() || !command.is_absolute() {
            return false;
        }
        let args = &self.record["args"];
        if self.engine == "codex"
            && args
                .as_array()
                .is_some_and(|a| a.last().is_some_and(|v| v == "app-server"))
        {
            return ["CODEX_PATH", "CODEX_HOME", "CODEX_SQLITE_HOME"]
                .iter()
                .all(|key| {
                    native::variable(&self.record, key).is_none_or(|s| Path::new(&s).is_absolute())
                })
                && (args.as_array().is_some_and(|a| a.len() == 1)
                    || args[0]
                        .as_str()
                        .is_some_and(|s| Path::new(&s).is_absolute()));
        }
        let version = self.record["managed"].get("version");
        let (entry, binary, paths) = match self.engine.as_str() {
            CODEFREE => {
                if let Some(v) = version
                    && metadata(CODEFREE).is_none_or(|m| m["version"] != *v)
                {
                    return false;
                }
                (
                    "@bryanhu/codefree-o-acp/dist/cli.js",
                    "codefree-o-acp",
                    &[
                        "CODEFREE_O_PATH",
                        "OPENCODE_CONFIG",
                        "OPENCODE_CONFIG_DIR",
                        "OPENCODE_DB",
                        "OPENCODE_TEST_HOME",
                        "HOME",
                        "USERPROFILE",
                    ][..],
                )
            }
            "codex" if version.is_none_or(|v| v == SHARED_CODEX) => (
                "@agentclientprotocol/codex-acp/dist/index.js",
                "codex-acp",
                &["CODEX_PATH", "CODEX_SQLITE_HOME", "CODEX_HOME"][..],
            ),
            _ => return false,
        };
        let Some(name) = command.file_name().and_then(|s| s.to_str()) else {
            return false;
        };
        let name = name.strip_suffix(".exe").unwrap_or(name);
        let launcher = if name == "node" {
            (self.engine == "codex" || args.as_array().is_some_and(|a| a.len() == 1))
                && args[0]
                    .as_str()
                    .map(Path::new)
                    .is_some_and(|p| p.is_absolute() && p.ends_with(entry))
        } else {
            name == binary && (self.engine == "codex" || args.as_array().is_some_and(Vec::is_empty))
        };
        launcher
            && paths.iter().all(|key| {
                native::variable(&self.record, key).is_none_or(|v| Path::new(&v).is_absolute())
            })
    }

    // agy 会在进程内累积不同目录的技能与 MCP。两种官方启动方式都只允许
    // 同一工作区复用，保持原启动目录和托管安装的每会话独立进程参数。
    fn workspace_agy(&self) -> bool {
        !legacy_antigravity(&self.record)
            && self.record["command"].as_str().is_some_and(|s| Path::new(s).is_absolute())
            && self.record["managed"].get("version").is_none_or(|v| v == WORKSPACE_AGY)
            && self.record["args"].as_array().is_some_and(|args| {
                matches!(args.as_slice(), [acp] if acp == "acp")
                    || matches!(args.as_slice(), [acp, flag] if acp == "acp" && flag == "--process-per-session")
            })
    }
}

struct Preview {
    cwd: PathBuf,
    params: Value,
    native_model: Option<String>,
    reply: oneshot::Sender<Result<Value>>,
}

pub(in crate::agents) struct Group {
    binding: Rc<live::Binding>,
    projects: RefCell<HashMap<PathBuf, String>>,
    roots: Vec<PathBuf>,
    ready: watch::Sender<Option<Result<Scope>>>,
    stop: CancellationToken,
    remaining: Cell<usize>,
    shutting_down: Cell<bool>,
    abandoned: RefCell<BTreeSet<String>>,
    tx: mpsc::Sender<Job>,
    previews: mpsc::Sender<Preview>,
    idle: Cell<bool>,
    routes: Routes,
}

impl Group {
    // 只复用已完成握手的当前身份。预览一旦入队，由进程驱动到关闭，调用方取消不会泄漏临时会话。
    pub(super) async fn preview(
        engine: &str,
        record: &Value,
        saved: &Value,
        request: &settings::Request<'_>,
    ) -> Option<Result<Value>> {
        let (host, cwd) = (request.host, request.cwd);
        if host
            .agents
            .groups
            .borrow()
            .iter()
            .all(|g| g.strong_count() == 0)
        {
            return None;
        }
        let (_, _, revision) = host.agents.source_at(engine, Some(cwd)).await.ok()?;
        let rx = host
            .agents
            .groups
            .borrow()
            .iter()
            .filter_map(|g| g.upgrade())
            .find_map(|g| {
                if g.remaining.get() == 0
                    || !matches!(*g.ready.borrow(), Some(Ok(Scope::Agent)))
                    || g.binding.engine != engine
                    || !g.accepts(cwd, &revision)
                    || &g.binding.record != record
                    || &g.binding.saved != saved
                {
                    return None;
                }
                let (reply, rx) = oneshot::channel();
                g.previews
                    .try_send(Preview {
                        cwd: cwd.to_owned(),
                        params: request.params.clone(),
                        native_model: request.native_model.clone(),
                        reply,
                    })
                    .ok()?;
                g.remember(cwd, &revision);
                g.idle.set(false);
                Some(rx)
            })?;
        Some(rx.await.unwrap_or(Err(FAILED)))
    }

    pub(in crate::agents) fn reserve_preview(&self) -> Result<()> {
        let remaining = self.remaining.get().checked_sub(1).ok_or(FAILED)?;
        self.remaining.set(remaining);
        Ok(())
    }

    pub(in crate::agents) fn register_preview(&self, id: &str) -> Result<()> {
        // 预览无需聊天路由，仍须保留 ID，重复 ID 不能登记为后台会话或关闭。
        self.routes.register(id, None, false)
    }

    pub(in crate::agents) fn stop(&self, engine: &str) {
        if self.binding.engine == engine {
            self.remaining.set(0);
            self.stop.cancel();
        }
    }

    // 原生服务会按目录缓存工具、命令和模型。每个进程只接纳同一目录的一份配置，
    // 即使该目录暂时没有会话，也不能让新配置误用尚未回收的旧实例。
    fn accepts(&self, cwd: &Path, revision: &snapshot::Revision) -> bool {
        let old = &self.binding.revision;
        match &revision.process {
            None => old == revision,
            Some(_) => {
                old.process == revision.process
                    && self
                        .projects
                        .borrow()
                        .get(cwd)
                        .is_none_or(|key| key == &revision.key)
            }
        }
    }

    fn remember(&self, cwd: &Path, revision: &snapshot::Revision) {
        if revision.process.is_some() {
            self.projects
                .borrow_mut()
                .insert(cwd.to_owned(), revision.key.clone());
        }
    }

    fn matches(&self, job: &Job, across_projects: bool) -> bool {
        let old = &self.binding;
        let b = &job.binding;
        !self.stop.is_cancelled()
            && old.engine == b.engine
            && old.record == b.record
            && old.route == b.route
            && old.saved == b.saved
            && if across_projects {
                self.accepts(&b.cwd, &b.revision)
            } else {
                old.revision == b.revision
                    && old.project == b.project
                    && old.cwd == b.cwd
                    && self.roots == job.roots
            }
    }

    // 必须先隔离再等待 session/close。取消回执发出后，客户端可能立刻重新打开同一个任务。
    pub(in crate::agents) fn quarantine(&self, id: &str) {
        self.remaining.set(0);
        self.abandoned.borrow_mut().insert(id.to_owned());
    }

    pub(super) fn blocks(&self, engine: &str, id: &str) -> bool {
        self.binding.engine == engine && self.abandoned.borrow().contains(id)
    }

    pub(super) fn begin_shutdown(&self) {
        self.remaining.set(0);
        self.shutting_down.set(true);
        // SDK 断流可能直接丢弃会话 future，弱引用失效不代表原生会话已关闭。
        // 只有正常处理到 finish 的路由才能跳过退出等待。
        if let Ok(table) = self.routes.0.lock() {
            for (id, route) in &table.roots {
                if route.is_some() {
                    self.abandoned.borrow_mut().insert(id.to_string());
                }
            }
        }
    }

    pub(super) fn retiring_session(&self, engine: &str, id: &str) -> Option<mpsc::Sender<Job>> {
        (self.shutting_down.get() && self.blocks(engine, id)).then(|| self.tx.clone())
    }
}

pub(super) struct Process {
    pub(super) window: Option<(String, cursors::Window)>,
    first: CancellationToken,
    first_is_fork: bool,
    pub(super) group: Rc<Group>,
    jobs: mpsc::Receiver<Job>,
    previews: mpsc::Receiver<Preview>,
    pub(super) commands: preview::Commands,
    last: Option<oneshot::Sender<()>>,
}

impl Fork {
    async fn request(
        &self,
        cx: &ConnectionTo<Agent>,
        init: &InitializeResponse,
        cwd: &Path,
        roots: Vec<PathBuf>,
        window: Option<&(String, cursors::Window)>,
    ) -> Result<agent_client_protocol::v1::schema::ForkSessionResponse> {
        let id = self.source.as_str();
        let caps = &init.agent_capabilities.session_capabilities;
        if caps.fork.is_none() {
            return Err(FAILED);
        }

        let roots = if caps.additional_directories.is_some() {
            settings::verified_roots(roots).await?
        } else {
            Vec::new()
        };
        #[cfg(windows)]
        let cwd = dunce::simplified(cwd);
        let mut req =
            agent_client_protocol::v1::schema::ForkSessionRequest::new(id.to_owned(), cwd);
        if let Some((anchor, full)) = &self.point {
            if !init.agent_capabilities.load_session {
                return Err(FAILED);
            }
            let (_, window) = window.ok_or(FAILED)?;
            let load =
                LoadSessionRequest::new(id.to_owned(), cwd).additional_directories(roots.clone());
            *window.lock().map_err(|_| FAILED)? = Some(cursors::Cursors::new(anchor, *full));
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => return Err(FAILED),
                result = timeout(Duration::from_secs(120), cx.send_request(load).block_task()) => {
                    result.map_err(|_| FAILED)?.map_err(|_| FAILED)?;
                }
            }
            let cursors = window.lock().map_err(|_| FAILED)?.take().ok_or(FAILED)?;
            // 历史分支不能退回无游标请求，否则 Agent 会复制整个会话。
            let cursor = cursors.select().ok_or(FAILED)?;
            req = req.cursor_id(agent_client_protocol::v1::schema::CursorId::new(cursor));
        }
        let req = req.additional_directories(roots);
        let response = timeout(Duration::from_secs(120), cx.send_request(req).block_task())
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?;
        let child: &str = response.session_id.0.as_ref();
        if child.trim().is_empty() || child.len() > 1024 || child == id {
            return Err(FAILED);
        }
        Ok(response)
    }
}

impl Process {
    pub(super) async fn attach(host: &Host, mut job: Job) -> Option<Self> {
        let b = &job.binding;
        // 共享进程在中立目录握手。入池前按会话目录解析模型，配置损坏时不启动
        // 新进程、不占用路由，也不影响同进程中的其他项目。
        if b.engine == CODEFREE {
            match codefree_models::native_model(&b.record, &b.cwd).await {
                Ok(model) => job.native_model = model,
                Err(error) => {
                    job.fail(error);
                    return None;
                }
            }
        }
        if b.engine != "codex"
            && matches!(&job.initial, Some(Startup::Fork(f)) if f.point.is_some())
        {
            return Some(Self::start(host, job));
        }
        let neutral = b.neutral();
        // 只等待一次冷启动，握手后重新检查能力、容量和路由。不支持共享的适配器
        // 可并行启动各自的连接，避免依次等待所有其他请求握手。
        for can_wait in [true, false] {
            let mut waiting = None;
            {
                let mut groups = host.agents.groups.borrow_mut();
                groups.retain(|g| g.strong_count() > 0);
                for group in groups.iter().filter_map(|g| g.upgrade()) {
                    let scope = match *group.ready.borrow() {
                        Some(Ok(scope)) => scope,
                        None if can_wait && group.matches(&job, neutral) => {
                            waiting = Some(group.ready.subscribe());
                            continue;
                        }
                        _ => continue,
                    };
                    if group.remaining.get() > 0
                        && group.matches(&job, scope == Scope::Agent)
                        && let Ok(permit) = group.tx.try_reserve()
                        && match &job.initial {
                            Some(Startup::Fork(fork)) => {
                                group.routes.lookup(&fork.source).is_some()
                            }
                            Some(Startup::Create(_)) => scope != Scope::Resume,
                            None => group.routes.insert(&b.id, &job.updates),
                        }
                    {
                        // new/fork 的 ID 要等响应才能登记，入队就先占用根路由预算。
                        group.remaining.set(group.remaining.get() - 1);
                        group.remember(&b.cwd, &b.revision);
                        group.idle.set(false);
                        permit.send(job);
                        return None;
                    }
                }
            }
            let Some(mut ready) = waiting else { break };
            tokio::select! {
                _ = job.cancel().cancelled() => return None,
                _ = ready.changed() => (),
            }
            if let Some(Err(error)) = *ready.borrow() {
                job.fail(error);
                return None;
            }
        }
        Some(Self::start(host, job))
    }

    fn start(host: &Host, job: Job) -> Self {
        let b = &job.binding;
        let mut groups = host.agents.groups.borrow_mut();
        groups.retain(|g| g.strong_count() > 0);
        let (tx, jobs) = mpsc::channel(host.sessions.max_capacity());
        let (previews, requests) = mpsc::channel(1);
        let group = Rc::new(Group {
            binding: b.clone(),
            projects: RefCell::default(),
            roots: job.roots.clone(),
            tx,
            previews,
            idle: Cell::new(false),
            ready: watch::channel(None).0,
            stop: CancellationToken::new(),
            remaining: Cell::new(0),
            shutting_down: Cell::new(false),
            abandoned: RefCell::default(),
            routes: Routes::default(),
        });
        group.remember(&b.cwd, &b.revision);
        let window = match &job.initial {
            Some(Startup::Create(_)) => None,
            Some(Startup::Fork(_)) if b.engine == "codex" => None,
            Some(Startup::Fork(fork)) => fork
                .point
                .as_ref()
                .map(|_| (fork.source.clone(), Default::default())),
            None => {
                group.routes.insert(&b.id, &job.updates);
                None
            }
        };
        groups.push(Rc::downgrade(&group));
        let first = job.cancel().clone();
        let first_is_fork = matches!(job.initial, Some(Startup::Fork(_)));
        let _ = group.tx.try_send(job);
        Self {
            window,
            first,
            first_is_fork,
            group,
            jobs,
            previews: requests,
            commands: watch::channel(HashMap::new()).0,
            last: None,
        }
    }

    pub(super) fn routes(&self) -> Routes {
        self.group.routes.clone()
    }

    pub(super) async fn run(mut self, host: &Host) {
        let group = self.group.clone();
        let b = &group.binding;
        let first = self.first.clone();
        // 首个任务仅在独自等待握手时拥有进程的取消权。就绪后由各会话自行收尾。
        let cancelled = async {
            first.cancelled().await;
            group.ready.closed().await;
            if group.ready.borrow().is_some() {
                std::future::pending::<()>().await;
            }
        };
        let connect = async {
            // 进程不能继承首个项目的本地配置，各会话仍显式传入自己的授权目录。
            let neutral = if self.window.is_none() && b.neutral() {
                Some(
                    spawn_blocking(|| {
                        #[cfg(unix)]
                        {
                            tempfile::Builder::new()
                                .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
                                .tempdir()
                        }
                        #[cfg(not(unix))]
                        tempfile::tempdir()
                    })
                    .await
                    .map_err(|_| FAILED)?
                    .map_err(|_| FAILED)?,
                )
            } else {
                None
            };
            let cwd = neutral.as_ref().map_or(b.cwd.as_path(), |dir| dir.path());
            probe_session(
                &b.engine,
                &b.record,
                cwd,
                Action::Pool(&mut self, host),
                &b.saved,
                b.route.as_deref(),
                None,
            )
            .await
        };
        let result = tokio::select! {
            _ = cancelled => Err(FAILED),
            result = connect => result,
        };
        if let Err(error) = result {
            group.remaining.set(0);
            if group.ready.borrow().is_none() {
                group.ready.send_replace(Some(Err(error)));
            }
            while let Ok(job) = self.jobs.try_recv() {
                job.fail(error);
            }
        }
        // 最后一个使用者必须等进程真正退出后才能交还缓存租约。
        drop(self.last.take());
    }

    pub(super) async fn serve(
        &mut self,
        host: &Host,
        cx: &ConnectionTo<Agent>,
        init: &InitializeResponse,
        codefree: bool,
        agy: bool,
    ) -> Result<Value> {
        let caps = &init.agent_capabilities.session_capabilities;
        let restorable = caps.resume.is_some() || init.agent_capabilities.load_session;
        let close = caps.close.is_some();
        let group = &*self.group.clone();
        let binding = &group.binding;
        let info = init.agent_info.as_ref();
        let shared = match binding.engine.as_str() {
            "codex" => info.is_some_and(|i| {
                i.name == "@agentclientprotocol/codex-acp" && i.version == SHARED_CODEX
            }),
            _ => codefree && shared_codefree(init),
        };
        let scope = if shared && self.window.is_none() && binding.neutral() {
            Scope::Agent
        } else if codefree
            || (agy && info.is_some_and(|i| i.version == WORKSPACE_AGY) && binding.workspace_agy())
        {
            Scope::Workspace
        } else {
            Scope::Resume
        };
        if close
            && restorable
            && (scope != Scope::Resume || !binding.id.is_empty() || self.first_is_fork)
            && self.window.is_none()
            && !self.group.stop.is_cancelled()
        {
            // 首个任务已占用一个根 ID，已关闭会话也不能复用其 ID。
            self.group.remaining.set(64 - 1);
        }
        self.group.ready.send_replace(Some(Ok(scope)));
        if !restorable && !binding.id.is_empty() {
            return Err(FAILED);
        }
        let routes = &group.routes;
        let window = &self.window.clone();
        let run = |mut job: Job| async move {
            // 被取消的首个任务可能仍有同批握手的等待者。尚未向 Agent 发请求时
            // 只撤销自己的占位，不能把其他会话一起隔离。
            if job.cancel().is_cancelled() || job.stop.is_cancelled() {
                routes.finish(&job.binding.id);
                return (job.finished, None);
            }
            if caps.additional_directories.is_none() {
                job.roots.clear();
            }
            let binding = job.binding.clone();
            let native = job.native_model.as_deref();
            let mut active_id = binding.id.clone();
            let mut provider_mismatch = false;
            let result = async {
                initialize_session(init, &binding.engine, &job.updates, scope == Scope::Agent)?;
                if let Some(Startup::Create(initial)) = job.initial {
                    let request = settings::Creation {
                        overrides: initial.overrides.each_ref().map(Option::as_ref),
                        host,
                        task: &initial.task,
                        previous: initial.previous.as_ref(),
                        cwd: &binding.cwd,
                        dir: &initial.dir,
                        key: &initial.key,
                        cancel: &initial.cancel,
                        change: initial.change.as_ref(),
                        include_state: initial.state,
                        roots: job.roots,
                        routes: routes.clone(),
                        bound: &mut None,
                        live: Some(Box::new(live::Opening {
                            active_id: &mut active_id,
                            observer: job.observer,
                            stop: job.stop,
                            updates: job.updates,
                            commands: job.requests,
                            reply: initial.reply,
                        })),
                    };
                    return settings::create(
                        cx, request, &binding.saved, native, codefree, close, agy,
                    ).await;
                }
                if let Some(Startup::Fork(fork)) = job.initial {
                    let response = fork
                        .request(cx, init, &binding.cwd, job.roots, window.as_ref())
                        .await?;
                    let child: &str = response.session_id.0.as_ref();
                    // fork 返回的会话已经激活。直接挂接原连接，不关闭子会话或再次 load/resume。
                    routes.open(child, &job.updates)?;
                    active_id = child.to_owned();
                    let config = job.updates.lock().map_err(|_| FAILED)?.config.clone();
                    let state = settings::Session::open(
                        cx,
                        response.session_id.clone(),
                        response.config_options,
                        response.modes,
                        codefree,
                        agy,
                        Some(config),
                    )?;
                    if fork.point.is_some() {
                        let closed = close && close_session(cx, fork.source.into()).await.is_ok();
                        if !closed && binding.engine == "codex" {
                            // 专用进程仍可能持有源写锁。保留分支 ID，子会话下次从原生历史恢复。
                            let _ = fork.reply.send((child.to_owned(), false));
                            return Ok(Value::Null);
                        }
                    }
                    let _ = fork.reply.send((child.to_owned(), true));
                    let result = tokio::select! {
                        _ = job.stop.cancelled() => Err(FAILED),
                        result = settings::serve(state, job.updates, job.observer, Some(job.requests), false) => result,
                    };
                    if close {
                        if result.is_err() {
                            group.quarantine(child);
                        }
                        close_session(cx, response.session_id).await?;
                    }
                    return result;
                }
                let state = job.updates.lock().map_err(|_| FAILED)?.state.clone();
                let request = settings::Resume {
                    mismatch: &state.mismatch,
                    overrides: [None; 2],
                    roots: job.roots,
                    id: &binding.id,
                    cwd: &binding.cwd,
                    frozen: None,
                    values: job.values.as_ref(),
                    change: None,
                    observer: job.observer,
                    updates: job.updates,
                    include_state: false,
                    live: Some((group, job.requests)),
                };
                let result = tokio::select! {
                    biased;
                    _ = job.stop.cancelled() => Err(FAILED),
                    result = settings::resume(cx, request, native, codefree, caps.resume.is_some(), close, agy) => result,
                };
                // 旧线程的供应商 ID 不匹配时，宿主会另开兼容连接重试。
                // 当前连接没有接管该线程，不能因此退役其他项目正在共用的进程。
                provider_mismatch = binding.engine == "codex" && state.mismatch.get().is_some();
                result
            }
            .await;
            routes.finish(&active_id);
            // 明确拒绝恢复说明本连接从未获得该线程的写入权，无需隔离同进程的其他任务。
            // 取消、断流等无法确认原生状态的错误仍走整组退役流程。
            let abandoned = match result {
                Ok(_) | Err(EXTERNAL_WRITER) => None,
                Err(FAILED) if provider_mismatch => None,
                Err(_) if active_id.is_empty() => {
                    // 原生创建结果不明确，不能接收新任务，也不能误关已有会话。
                    group.remaining.set(0);
                    None
                }
                Err(_) => Some(active_id),
            };
            (job.finished, abandoned)
        };
        let commands = &self.commands.clone();
        let preview = |request: Preview| async move {
            if request.reply.is_closed() || group.remaining.get() == 0 {
                return;
            }
            // 同时只探测一份草稿。只在本次请求期间接收未认领 ID 的命令公告，
            // 临时会话和并发新建会话各自按响应 ID 取值。
            let include = request.params["includeCommands"] == true;
            let _listening = include.then(|| commands.subscribe());
            let mut patch = None;
            let mut req = settings::Request::preview(
                host,
                &request.cwd,
                &request.params,
                &mut patch,
                include.then(|| commands.clone()),
            );
            req.native_model = request.native_model;
            req.refresh_model = codefree;
            let result = settings::run(
                cx,
                &binding.engine,
                req,
                &binding.saved,
                caps,
                false,
                Some(group),
            )
            .await;
            commands.send_modify(HashMap::clear);
            // 预览失败可能伴随未知的创建结果、重复 ID 或关闭失败。保留已在运行的任务，
            // 不再向该进程分配新会话，也不在另一进程重试本次预览。
            if result.is_err() {
                group.remaining.set(0);
            }
            let _ = request.reply.send(result);
        };
        self.drive(host, scope, cx.incoming_closed(), run, preview)
            .await
    }

    // 进程的租约、容量、断流隔离与空闲回收独立于协议。连接只负责打开和驱动自己的会话。
    async fn drive<J, P>(
        &mut self,
        host: &Host,
        scope: Scope,
        closed: impl Future,
        run: impl Fn(Job) -> J,
        preview: impl Fn(Preview) -> P,
    ) -> Result<Value>
    where
        J: Future<Output = (oneshot::Sender<()>, Option<String>)>,
        P: Future<Output = ()>,
    {
        let group = &self.group;
        let routes = &group.routes;
        let binding = &group.binding;
        tokio::pin!(closed);
        let mut sessions = FuturesUnordered::new();
        let mut previews = FuturesUnordered::new();
        loop {
            let idle = sessions.is_empty() && previews.is_empty();
            tokio::select! {
                biased;
                Some(job) = self.jobs.recv() => sessions.push(run(job)),
                Some(request) = self.previews.recv(), if previews.is_empty() => previews.push(preview(request)),
                Some(()) = previews.next(), if !previews.is_empty() => (),
                Some((finished, abandoned)) = sessions.next(), if !sessions.is_empty() => {
                    // 单项异常后隔离整个进程，不再分配新任务。其余已接收的会话仍可正常收尾。
                    if let Some(id) = abandoned {
                        group.quarantine(&id);
                        for (_, updates) in routes.active() {
                            if let Ok(state) = updates.lock() {
                                state.state.retire.cancel();
                            }
                        }
                    }
                    if sessions.is_empty() && (scope != Scope::Agent || group.remaining.get() == 0) {
                        self.last = Some(finished);
                    }
                }
                _ = group.stop.cancelled(), if sessions.is_empty() => break,
                _ = tokio::time::sleep(Duration::from_secs(30)), if idle => break,
                // Agent 可能只关闭 stdout 而继续运行。SDK 会拒绝在途请求，但空闲会话
                // 没有响应可等待，必须主动结束连接，避免在进程清理期间继续分配任务。
                _ = &mut closed => {
                    group.remaining.set(0);
                    return Err(FAILED);
                }
            }
            if sessions.is_empty()
                && previews.is_empty()
                && self.jobs.is_empty()
                && self.previews.is_empty()
            {
                if scope != Scope::Agent || group.remaining.get() == 0 {
                    break;
                }
                // 每个引擎只保留最近空闲的一个共享进程，避免切换配置或重开已关闭 ID 时堆积。
                for other in host
                    .agents
                    .groups
                    .borrow()
                    .iter()
                    .filter_map(|g| g.upgrade())
                {
                    if other.idle.get() {
                        other.stop(&binding.engine);
                    }
                }
                group.idle.set(true);
            }
        }
        group.remaining.set(0);
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_routes_reject_reparenting_late_notifications_and_ambiguous_urls() {
        let routes = Routes::default();
        let session = |id: &str| {
            let state = live::SharedUpdates::default();
            let (tx, _) = mpsc::channel(1);
            {
                let mut updates = state.lock().unwrap();
                updates.events = Some(tx);
                updates
                    .opened
                    .lock()
                    .unwrap()
                    .push_back(("url".into(), json!({"taskId":id})));
            }
            assert!(routes.insert(id, &state));
            state
        };
        let a = session("a");
        let b = session("b");
        let spawn = json!({"sessionUpdate":"subagent_spawned","subagentSessionId":"worker"});
        let tree = routes.lookup("a").unwrap().2;
        assert!(routes.child(&tree, "a", "a", &spawn).is_some());
        assert!(
            routes
                .child(&routes.lookup("b").unwrap().2, "b", "b", &spawn)
                .is_none()
        );
        assert!(Arc::ptr_eq(&routes.lookup("worker").unwrap().1, &a));
        assert!(routes.completion(&json!({"elicitationId":"url"})).is_none());
        assert_eq!(
            routes
                .completion(&json!({"elicitationId":"url","sessionId":"b"}))
                .unwrap()
                .1["taskId"],
            "b"
        );
        routes.finish("a");
        assert!(routes.lookup("worker").is_none());
        assert!(!routes.insert("worker", &b));
        assert!(!routes.insert("a", &b));
    }
}
