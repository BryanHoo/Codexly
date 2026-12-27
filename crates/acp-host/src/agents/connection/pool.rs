use super::*;
use futures_util::{StreamExt, stream::FuturesUnordered};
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
}

#[derive(Clone, Default)]
pub(in crate::agents) struct Routes(Arc<Mutex<Table>>);

impl Routes {
    pub(in crate::agents) fn insert(&self, id: &str, updates: &live::SharedUpdates) -> bool {
        let Ok(mut table) = self.0.lock() else {
            return false;
        };
        if table.roots.contains_key(id) || table.children.contains_key(id) {
            return false;
        }
        table.roots.insert(
            Arc::from(id),
            Some((Arc::downgrade(updates), Tree::default())),
        );
        true
    }

    pub(super) fn lookup(&self, id: &str) -> Option<(Arc<str>, live::SharedUpdates, Tree)> {
        let table = self.0.lock().ok()?;
        let root = table.children.get(id).map_or(id, AsRef::as_ref);
        let (root, route) = table.roots.get_key_value(root)?;
        let (state, tree) = route.as_ref()?;
        Some((root.clone(), state.upgrade()?, tree.clone()))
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
    pub fork: Option<Fork>,
    pub binding: Rc<live::Binding>,
    pub roots: Vec<PathBuf>,
    pub updates: live::SharedUpdates,
    pub values: Option<Value>,
    pub observer: Option<snapshot::Observer>,
    pub requests: mpsc::Receiver<live::Request>,
    pub stop: CancellationToken,
    pub finished: oneshot::Sender<()>,
}

pub(in crate::agents) struct Group {
    binding: Rc<live::Binding>,
    roots: Vec<PathBuf>,
    remaining: Cell<usize>,
    shutting_down: Cell<bool>,
    abandoned: RefCell<BTreeSet<String>>,
    tx: mpsc::Sender<Job>,
    routes: Routes,
}

impl Group {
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
    pub(super) opening: Arc<Mutex<HashMap<String, live::Updates>>>,
    first: CancellationToken,
    pub(super) group: Rc<Group>,
    jobs: mpsc::Receiver<Job>,
    last: Option<oneshot::Sender<()>>,
}

impl Fork {
    async fn request(
        &mut self,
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
        if caps.options.is_some() {
            req.config_options = std::mem::take(&mut self.initial);
        }
        if let Some((anchor, full)) = &self.point {
            if !init.agent_capabilities.load_session {
                return Err(FAILED);
            }
            let (_, window) = window.ok_or(FAILED)?;
            let load =
                LoadSessionRequest::new(id.to_owned(), cwd).additional_directories(roots.clone());
            *window.lock().map_err(|_| FAILED)? = Some(cursors::Cursors::new(anchor, *full));
            timeout(Duration::from_secs(120), cx.send_request(load).block_task())
                .await
                .map_err(|_| FAILED)?
                .map_err(|_| FAILED)?;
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
    // 只有完成握手、恢复供应商且能单独关闭会话的连接才可接收其他任务。
    pub(super) fn attach(host: &Host, job: Job) -> Option<Self> {
        let mut groups = host.agents.groups.borrow_mut();
        groups.retain(|g| g.strong_count() > 0);
        let b = &job.binding;
        for group in groups.iter().filter_map(|g| g.upgrade()) {
            let old = &group.binding;
            if group.remaining.get() > 0
                && old.engine == b.engine
                && old.project == b.project
                && old.cwd == b.cwd
                && old.revision == b.revision
                && old.record == b.record
                && old.route == b.route
                && group.roots == job.roots
                && let Ok(permit) = group.tx.try_reserve()
                // 末尾分支直接交给来源连接。历史分支需独立回放，不能覆盖其他任务的游标。
                && match &job.fork {
                    Some(fork) => fork.point.is_none() && group.routes.lookup(&fork.source).is_some(),
                    None => group.routes.insert(&b.id, &job.updates),
                }
            {
                // fork 的新 ID 只有响应后才知道。入队时就占用名额，避免原生分支已创建却无法登记。
                group.remaining.set(group.remaining.get() - 1);
                permit.send(job);
                return None;
            }
        }
        let (tx, jobs) = mpsc::channel(host.sessions.max_capacity());
        let group = Rc::new(Group {
            binding: b.clone(),
            roots: job.roots.clone(),
            tx,
            remaining: Cell::new(0),
            shutting_down: Cell::new(false),
            abandoned: RefCell::default(),
            routes: Routes::default(),
        });
        let window = match &job.fork {
            Some(fork) => fork
                .point
                .as_ref()
                .map(|_| (fork.source.clone(), Default::default())),
            None => {
                group.routes.insert(&b.id, &job.updates);
                None
            }
        };
        groups.push(Rc::downgrade(&group));
        let first = job.stop.clone();
        let _ = group.tx.try_send(job);
        Some(Self {
            window,
            opening: Default::default(),
            first,
            group,
            jobs,
            last: None,
        })
    }

    pub(super) fn routes(&self) -> Routes {
        self.group.routes.clone()
    }

    pub(super) async fn run(mut self) {
        let b = self.group.binding.clone();
        let first = self.first.clone();
        let group = self.group.clone();
        // 首次握手期间取消仍应立即终止进程。已有其他会话时，只撤销对应的任务。
        let cancelled = async {
            first.cancelled().await;
            if group
                .routes
                .0
                .lock()
                .is_ok_and(|entries| entries.roots.len() > 1)
            {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _=cancelled=>(),
            result=probe_session(&b.engine,&b.record,&b.cwd,Action::Pool(&mut self),&b.saved,b.route.as_deref())=>{
                // 进程未能启动时，首个恢复请求还在队列里。交还真实原因，已执行的会话由各自的命令循环收尾。
                if let Err(error) = result {
                    while let Ok(mut job) = self.jobs.try_recv() {
                        if let Ok(first) = job.requests.try_recv() {
                            let _ = first.reply.send(Err(error));
                        }
                    }
                }
            },
        }
        // 最后一个使用者必须等进程真正退出后才能交还缓存租约。
        drop(self.last.take());
    }

    pub(super) async fn serve(
        &mut self,
        cx: &ConnectionTo<Agent>,
        init: &InitializeResponse,
        native: Option<&str>,
        codefree: bool,
        agy: bool,
    ) -> Result<Value> {
        let caps = &init.agent_capabilities.session_capabilities;
        if caps.resume.is_none()
            && !init.agent_capabilities.load_session
            && !self.group.binding.id.is_empty()
        {
            return Err(FAILED);
        }
        let close = caps.close.is_some();
        if close && (caps.resume.is_some() || init.agent_capabilities.load_session) {
            // 首个任务已占用一个根 ID，已关闭会话也不能复用其 ID。
            self.group.remaining.set(64 - 1);
        }
        let mut sessions = FuturesUnordered::new();
        let routes = &self.group.routes;
        let group = &*self.group;
        let window = &self.window;
        let opening = &self.opening;
        let run = |mut job: Job| async move {
            let binding = job.binding.clone();
            let mut active_id = binding.id.clone();
            let result = async {
                initialize_session(init, &binding.engine, &job.updates)?;
                if let Some(mut fork) = job.fork.take() {
                    let configured = caps.options.is_some() && !fork.initial.is_empty();
                    let response = fork.request(cx, init, &binding.cwd, job.roots, window.as_ref()).await?;
                    let child: &str = response.session_id.0.as_ref();
                    // fork 返回的会话已经激活。直接挂接原连接，不关闭子会话或再次 load/resume。
                    let config = {
                        let early = opening.lock().map_err(|_| FAILED)?.remove(child);
                        let mut shared = job.updates.lock().map_err(|_| FAILED)?;
                        if let Some(early) = early {
                            shared.adopt_announcements(early);
                        }
                        shared.config.clone()
                    };
                    let state = settings::Session::open(
                        cx,
                        response.session_id.clone(),
                        response.config_options,
                        response.modes,
                        codefree,
                        agy,
                        Some(config),
                    )?;
                    if !routes.insert(child, &job.updates) {
                        return Err(FAILED);
                    }
                    active_id = child.to_owned();
                    if fork.point.is_some() && close {
                        // 分支已经创建。源会话清理失败不能吞掉新 ID，否则重试会创建重复分支。
                        let _ = close_session(cx, fork.source.into()).await;
                    }
                    let configuration = if configured { state.fork_configuration() } else { None };
                    let _ = fork.reply.send((child.to_owned(), configuration));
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
                let state=job.updates.lock().map_err(|_|FAILED)?.state.clone();
                let request = settings::Resume {
                    mismatch:&state.mismatch,
                    overrides: [None; 2],
                    roots: if caps.additional_directories.is_some() {
                        job.roots
                    } else {
                        vec![]
                    },
                    id: &binding.id,
                    cwd: &binding.cwd,
                    frozen: None,
                    values: job.values.as_ref(),
                    change: None,
                    observer: job.observer,
                    updates: job.updates,
                    include_state: false,
                    live: Some((group,job.requests)),
                };
                tokio::select! {
                    biased;
                    _=job.stop.cancelled()=>Err(FAILED),
                    result=settings::resume(cx,request,native,codefree,caps.resume.is_some(),close,agy)=>result,
                }
            }
            .await;
            routes.finish(&active_id);
            // 明确拒绝恢复说明本连接从未获得该线程的写入权，无需隔离同进程的其他任务。
            // 取消、断流等无法确认原生状态的错误仍走整组退役流程。
            let abandoned = match result {
                Ok(_) | Err(EXTERNAL_WRITER) => None,
                Err(_) if active_id.is_empty() => None,
                Err(_) => Some(active_id),
            };
            (job.finished, abandoned)
        };
        loop {
            tokio::select! {
                biased;
                Some(job)=self.jobs.recv()=>sessions.push(run(job)),
                Some((finished,abandoned))=sessions.next(),if !sessions.is_empty()=>{
                    // 单项异常后隔离整个进程，不再分配新任务。其余已接收的会话仍可正常收尾。
                    if let Some(id)=abandoned {
                        self.group.quarantine(&id);
                        for (_,updates) in self.group.routes.active(){
                            if let Ok(state)=updates.lock(){state.state.retire.cancel();}
                        }
                    }
                    if sessions.is_empty(){
                        self.group.remaining.set(0);
                        self.last=Some(finished);
                        return Ok(Value::Null);
                    }
                    drop(finished);
                }
                // Agent 可能只关闭 stdout 而继续运行。SDK 会拒绝在途请求，但空闲会话
                // 没有响应可等待，必须主动结束连接，避免在进程清理期间继续分配任务。
                _=cx.incoming_closed()=>{
                    self.group.remaining.set(0);
                    return Err(FAILED);
                }
            }
        }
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
