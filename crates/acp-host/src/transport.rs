use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const BUDGET: usize = 8 * 1024 * 1024;
const INVALID: &str = "ACP_HOST_TRANSPORT_INVALID_INPUT_FRAME";
const OUTPUT: &str = "ACP_HOST_TRANSPORT_STDOUT_FAILED";
type Status = Result<(), &'static str>;
type Reply = oneshot::Sender<Option<Value>>;

// 所有分派在同一个事件循环推进，回执表只在登记和移除时借用，不跨 await。
pub struct Host {
    pub(crate) sessions: mpsc::Sender<crate::agents::SessionJob>,
    pub(crate) maintenance: mpsc::Sender<()>,
    pub(crate) views: crate::task::Views,
    pub(crate) agents: crate::agents::Catalog,
    pub(crate) probes: mpsc::Sender<crate::agents::SnapshotProbe>,
    output: mpsc::Sender<Vec<u8>>,
    queued: Rc<Cell<usize>>,
    failed: CancellationToken,
    next: Cell<u64>,
    catalog: RefCell<HashMap<u64, Reply>>,
    requests: RefCell<HashMap<i64, (CancellationToken, bool)>>,
}

impl Host {
    pub(crate) fn send(&self, message: Value) -> Status {
        let mut bytes = serde_json::to_vec(&message).map_err(|_| OUTPUT)?;
        bytes.push(b'\n');
        let total = self.queued.get() + bytes.len();
        if total > BUDGET || self.output.try_send(bytes).is_err() {
            self.failed.cancel();
            return Err(OUTPUT);
        }
        self.queued.set(total);
        Ok(())
    }

    // 提交回执发出后允许复用请求编号，后台回合仍计入容量，但不能再接受该编号的取消。
    pub(crate) fn submitted(&self, id: i64, turn: &Value) -> Status {
        self.requests.borrow_mut().remove(&id).ok_or(INVALID)?;
        self.send(json!({"id":id,"result":turn}))
    }

    pub async fn call(&self, operation: &'static str, payload: Value) -> Option<Value> {
        if self.catalog.borrow().len() >= 64 {
            return None;
        }
        let id = self.next.get();
        self.next.set(id + 1);
        let (tx, rx) = oneshot::channel();
        self.catalog.borrow_mut().insert(id, tx);
        // 取消读取时也必须释放名额。迟到回执只能命中原编号，绝不重发。
        struct Pending<'a>(&'a Host, u64);
        impl Drop for Pending<'_> {
            fn drop(&mut self) {
                self.0.catalog.borrow_mut().remove(&self.1);
            }
        }
        let _pending = Pending(self, id);
        self.send(json!({"catalogId":id,"operation":operation,"payload":payload}))
            .ok()?;
        match timeout(Duration::from_secs(30), rx).await {
            Ok(reply) => reply.ok()?,
            Err(_) => {
                // 写锁回执丢失时必须退出，下一宿主才能在确认进程死亡后接管。
                if matches!(operation, "acp.storage.claim" | "acp.storage.release") {
                    self.failed.cancel();
                }
                None
            }
        }
    }

    async fn dispatch(
        &self,
        id: i64,
        message: Value,
        cancel: CancellationToken,
    ) -> (i64, Result<Value, &'static str>) {
        let result = match message["method"].as_str() {
            _ if !message["params"].is_null() && !message["params"].is_object() => None,
            Some("agents.progress") => Some(self.agents.progress()),
            Some(
                method @ ("agents.list" | "agents.install" | "agents.configure" | "agents.remove"),
            ) => {
                return (
                    id,
                    self.agents
                        .request(self, method, &message["params"], cancel)
                        .await,
                );
            }
            // 登录正在等待用户，轮询和答复不能排到同一 Agent 的身份操作后面。
            Some("agent.authElicitation") => {
                return (id, self.agents.auth_elicitation(&message["params"]));
            }
            Some(
                method @ ("catalog.import"
                | "settings.preview"
                | "settings.cache.read"
                | "settings.cache.refresh"
                | "settings.snapshot.read"
                | "settings.snapshot.refresh"
                | "agent.models"
                | "agent.legacyDefaults"
                | "settings.read"
                | "settings.write"
                | "settings.config.write"
                | "agent.quota"
                | "agent.inspect"
                | "agent.authenticate"
                | "agent.logout"
                | "providers.list"
                | "providers.set"
                | "providers.disable"),
            ) => {
                return (
                    id,
                    self.agents
                        .identity(self, method, &message["params"], &message["scope"], cancel)
                        .await,
                );
            }
            Some(
                method @ ("turn.start"
                | "prompt.start"
                | "task.read"
                | "task.retain"
                | "task.release"
                | "session.state.read"
                | "session.config.read"
                | "session.config.write"),
            ) => self.views.request(self, method, &message, cancel).await,
            Some(method @ "attachment.export") => {
                return (
                    id,
                    self.views
                        .request(self, method, &message, cancel)
                        .await
                        .ok_or("ATTACHMENT_NOT_FOUND"),
                );
            }
            Some("project.release") => self.views.close(self, &message["params"]).await,
            Some("task.start") => crate::task::start(self, message, cancel).await,
            _ => None,
        };
        (id, result.ok_or("ACP_HOST_REQUEST_FAILED"))
    }

    fn acknowledge(&self, id: u64, mut frame: Value) {
        if let Some(reply) = self.catalog.borrow_mut().remove(&id) {
            let result = if frame["error"].is_string() {
                None
            } else {
                frame.get_mut("result").map(Value::take)
            };
            let _ = reply.send(result);
        }
    }

    async fn listen(
        &self,
        releases: mpsc::Receiver<()>,
        mut sessions: mpsc::Receiver<crate::agents::SessionJob>,
        mut probes: mpsc::Receiver<crate::agents::SnapshotProbe>,
    ) -> Status {
        let mut active = FuturesUnordered::new();
        let mut live = FuturesUnordered::new();
        let mut input = BufReader::new(tokio::io::stdin());
        let mut line = Vec::new();

        let mut jobs = FuturesUnordered::new();
        let maintenance = crate::task::maintain(self, releases);
        tokio::pin!(maintenance);
        let prepare = self.agents.prepare(self);
        tokio::pin!(prepare);
        let mut prepared = false;
        loop {
            // read_until 可被完成的请求打断，已读部分仍计入本帧预算，LF 自身不计入。
            let mut reader = (&mut input).take((BUDGET + 1 - line.len()) as u64);
            tokio::select! {
                biased;
                _ = self.failed.cancelled() => return Err(OUTPUT),
                Some((id, result, turn)) = jobs.next(), if !jobs.is_empty() => {
                    let result: Result<Value, &str> = result;
                    if turn && result.is_ok(){continue;}
                    let (_,snapshot)=self.requests.borrow_mut().remove(&id).ok_or(INVALID)?;
                    self.send(match result {
                        Ok(value) => {
                            let mut frame = json!({"id":id});
                            // 由原生侧在收到本帧时捕获同一项目的事件检查点。
                            if snapshot {
                                frame["snapshotProjectId"] = value["projectId"].clone();
                            }
                            frame["result"] = value;
                            frame
                        }
                        Err(error) => json!({"id":id,"error":error}),
                    })?;
                    continue;
                }
                // SDK 连接需要持续轮询，但空闲会话不占前台请求名额和 Agent 身份锁。
                Some(())=live.next(), if !live.is_empty()=>continue,
                Some(session)=sessions.recv()=>{live.push(session.run());continue;}
                // 快照就绪后允许原连接继续拉取历史目录。仍在同一事件循环推进，EOF 一并回收子进程。
                Some(())=active.next(), if !active.is_empty()=>continue,
                Some(probe)=probes.recv(), if active.len()<32=>{
                    active.push(probe.run(self));
                    continue;
                }
                _ = &mut maintenance => return Err(OUTPUT),
                _ = &mut prepare, if !prepared => { prepared=true; continue; }
                read = reader.read_until(b'\n', &mut line) => read.map_err(|_| "ACP_HOST_STDIN_FAILED")?,
            };
            if line.is_empty() {
                return Ok(());
            }
            if line.last() != Some(&b'\n') {
                return Err(if line.len() > BUDGET {
                    "ACP_HOST_TRANSPORT_INPUT_FRAME_BUDGET_EXCEEDED"
                } else {
                    "ACP_HOST_TRUNCATED_INPUT"
                });
            }
            let frame: Value = serde_json::from_slice(&line).map_err(|_| INVALID)?;
            line.clear();
            if let Some(id) = frame.get("catalogId") {
                self.acknowledge(id.as_u64().ok_or(INVALID)?, frame);
            } else if let Some(id) = frame.get("cancelId") {
                let id = id.as_i64().ok_or(INVALID)?;
                if let Some((token, ..)) = self.requests.borrow().get(&id) {
                    token.cancel();
                }
            } else {
                let id = frame["id"]
                    .as_i64()
                    .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
                    .ok_or(INVALID)?;
                if self.requests.borrow().contains_key(&id) {
                    return Err(INVALID);
                }
                if jobs.len() >= 32 {
                    self.send(json!({"id":id,"error":"ACP_HOST_CAPACITY"}))?;
                    continue;
                }
                let cancel = CancellationToken::new();
                self.requests
                    .borrow_mut()
                    .insert(id, (cancel.clone(), frame["method"] == "task.read"));
                jobs.push(async move {
                    let turn = matches!(
                        frame["method"].as_str(),
                        Some("turn.start" | "prompt.start")
                    );
                    let (_, result) = self.dispatch(id, frame, cancel).await;
                    (id, result, turn)
                });
            }
        }
    }
}

pub async fn run(directory: std::path::PathBuf, application: Option<std::path::PathBuf>) -> Status {
    let (output, mut frames) = mpsc::channel(4096);
    let queued = Rc::new(Cell::new(0));
    let (probes, pending) = mpsc::channel(32);
    let (maintenance, releases) = mpsc::channel(1);
    let (sessions, session_jobs) = mpsc::channel(crate::agents::SESSION_LIMIT);
    let host = Host {
        sessions,
        maintenance,
        views: Default::default(),
        probes,
        agents: crate::agents::Catalog::new(directory, application),
        output,
        queued: queued.clone(),
        failed: CancellationToken::new(),
        next: Cell::new(1),
        catalog: RefCell::default(),
        requests: Default::default(),
    };
    let writer = async {
        let mut stdout = tokio::io::stdout();
        while let Some(bytes) = frames.recv().await {
            timeout(Duration::from_secs(45), async {
                stdout.write_all(&bytes).await?;
                stdout.flush().await
            })
            .await
            .map_err(|_| OUTPUT)?
            .map_err(|_| OUTPUT)?;
            queued.set(queued.get() - bytes.len());
        }
        Ok(())
    };
    // 正常 EOF 后释放唯一发送端，让写端排空已入队的响应。任一管道失败则立即终止。
    tokio::try_join!(
        async move { host.listen(releases, session_jobs, pending).await },
        writer
    )?;
    Ok(())
}
