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

use codexly_service::acp_transport::{
    CONTROL_REQUESTS, MAX_FRAME as BUDGET, MAX_REQUESTS, is_control,
};
const INVALID: &str = "ACP_HOST_TRANSPORT_INVALID_INPUT_FRAME";
const ENCODING: &str = "ACP_HOST_TRANSPORT_STDOUT_FRAME_ENCODING_FAILED";
const WRITE_FAILED: &str = "ACP_HOST_TRANSPORT_STDOUT_WRITE_FAILED";
const WORKER_CLOSED: &str = "ACP_HOST_TRANSPORT_BACKGROUND_WORKER_CLOSED";
const OUTPUT_FRAMES: usize = 4096;
type Status = Result<(), &'static str>;
type Reply = oneshot::Sender<Option<Value>>;

struct Outbound {
    bytes: Vec<u8>,
    written: Option<oneshot::Sender<()>>,
}

// 所有分派在同一个事件循环推进，回执表只在登记和移除时借用，不跨 await。
pub struct Host {
    pub(crate) cold_searches: tokio::sync::Semaphore,
    pub(crate) deletions: mpsc::Sender<Value>,
    pub(crate) titles: mpsc::Sender<crate::task::Title>,
    pub(crate) observations: mpsc::Sender<crate::agents::Observation>,
    pub(crate) sessions: mpsc::Sender<crate::agents::SessionJob>,
    pub(crate) maintenance: mpsc::Sender<()>,
    pub(crate) views: crate::task::Views,
    pub(crate) agents: crate::agents::Catalog,
    pub(crate) probes: mpsc::Sender<crate::agents::SnapshotProbe>,
    output: mpsc::Sender<Outbound>,
    queued: Rc<Cell<usize>>,
    drained: Rc<tokio::sync::Notify>,
    failed: mpsc::Sender<&'static str>,
    next: Cell<u64>,
    catalog: RefCell<HashMap<u64, Reply>>,
    requests: RefCell<HashMap<i64, (CancellationToken, bool, bool)>>,
}

fn frame(message: Value, available: usize) -> Result<Vec<u8>, &'static str> {
    let mut bytes = serde_json::to_vec(&message).map_err(|_| ENCODING)?;
    // 反向目录请求还未写出，单次超限可直接交给调用方处理，无需拆掉整个连接。
    if bytes.len() >= available && message["catalogId"].is_u64() {
        return Err("ACP_HOST_TRANSPORT_CATALOG_FRAME_BUDGET_EXCEEDED");
    }
    // 首屏还可能包含活动正文和多条待审批。预算不足时只拒绝本次读取，不确认事件检查点。
    if bytes.len() >= available && message["id"].is_i64() {
        bytes = serde_json::to_vec(&json!({"id":message["id"],"error":"ACP_HOST_REQUEST_FAILED"}))
            .map_err(|_| ENCODING)?;
    }
    bytes.push(b'\n');
    Ok(bytes)
}

impl Host {
    // 正文先让路，控制回执可继续入队。两类生产者都预留至少一个最大帧，
    // 同一事件循环中唤醒后重新检查余量，检查通过到同步入队之间不让出执行权。
    pub(crate) async fn wait_output(&self) {
        self.wait_below(BUDGET / 2, OUTPUT_FRAMES / 2).await;
    }

    pub(crate) async fn wait_reply(&self) {
        self.wait_below(BUDGET, OUTPUT_FRAMES / 4).await;
    }

    async fn wait_below(&self, bytes: usize, reserved: usize) {
        while self.queued.get() >= bytes || self.output.capacity() <= reserved {
            self.drained.notified().await;
        }
    }

    pub(crate) fn send(&self, message: Value) -> Status {
        self.enqueue(message, None)
    }

    fn enqueue(&self, message: Value, written: Option<oneshot::Sender<()>>) -> Status {
        let bytes = frame(message, BUDGET)?;
        let total = self.queued.get() + bytes.len();
        if bytes.len() > BUDGET
            || total > 2 * BUDGET
            || self.output.try_send(Outbound { bytes, written }).is_err()
        {
            let reason = "ACP_HOST_TRANSPORT_STDOUT_QUEUE_BUDGET_EXCEEDED";
            let _ = self.failed.try_send(reason);
            return Err(reason);
        }
        self.queued.set(total);
        Ok(())
    }

    // 提交回执发出后释放前台名额和请求编号，后台回合不能再接受该编号的取消。
    pub(crate) fn respond(&self, id: i64, result: Result<&Value, &str>) -> Status {
        self.requests.borrow_mut().remove(&id).ok_or(INVALID)?;
        self.send(match result {
            Ok(value) => json!({"id":id,"result":value}),
            Err(error) => json!({"id":id,"error":error}),
        })
    }

    // 首屏可以在后台修复前先交付。先释放请求编号，响应和修复事件共用同一输出队列。
    pub(crate) fn complete(&self, id: i64, result: Result<Value, &str>) -> Status {
        let (_, snapshot, _) = self.requests.borrow_mut().remove(&id).ok_or(INVALID)?;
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
        })
    }

    pub async fn call(&self, operation: &'static str, payload: Value) -> Option<Value> {
        // 目录写入可能包含整份排队输入。先等输出空间，再登记编号。
        // 释放跨进程写锁不能排在普通正文后面。
        if operation == "acp.storage.release" {
            self.wait_reply().await;
        } else {
            self.wait_output().await;
        }
        if self.catalog.borrow().len() >= 64 {
            return None;
        }
        let id = self.next.get();
        self.next.set(id + 1);
        let (tx, mut rx) = oneshot::channel();
        self.catalog.borrow_mut().insert(id, tx);
        // 取消读取时也必须释放名额。迟到回执只能命中原编号，绝不重发。
        struct Pending<'a>(&'a Host, u64);
        impl Drop for Pending<'_> {
            fn drop(&mut self) {
                self.0.catalog.borrow_mut().remove(&self.1);
            }
        }
        let _pending = Pending(self, id);
        let mut frame = json!({"catalogId":id,"operation":operation});
        frame["payload"] = payload;
        // 积压期间父进程可能还没读到目录请求，不能提前判定写锁回执丢失。
        // 同批后续大帧仍在写时，先到的回执可以直接完成当前调用。
        let (written, flushed) = oneshot::channel();
        self.enqueue(frame, Some(written)).ok()?;
        tokio::select! {
            reply = &mut rx => return reply.ok()?,
            result = flushed => result.ok()?,
        }
        match timeout(Duration::from_secs(30), rx).await {
            Ok(reply) => reply.ok()?,
            Err(_) => {
                // 写锁回执丢失时必须退出，下一宿主才能在确认进程死亡后接管。
                if matches!(operation, "acp.storage.claim" | "acp.storage.release") {
                    let _ = self
                        .failed
                        .try_send("ACP_HOST_TRANSPORT_STORAGE_LOCK_RESPONSE_TIMEOUT");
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
            Some(
                method @ ("validate.global" | "validate.project" | "validate.task"
                | "validate.turn"),
            ) => Some(Value::Bool(crate::validation::check(
                method,
                &message["params"],
            ))),
            Some(
                method @ ("application.instructions.targets" | "application.instructions.save"),
            ) => {
                self.agents
                    .instructions(self, method, &message["params"], &cancel)
                    .await
            }
            Some("application.generate") => {
                return (
                    id,
                    self.agents
                        .generate(self, &message["scope"], &message["params"], cancel)
                        .await,
                );
            }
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
            Some(method @ ("prompt.start" | "turn.steer" | "attachment.export"))
                if !crate::task::valid_request(method, &message["params"]) =>
            {
                None
            }
            Some("turn.steer") if message["params"]["queuedSubmissionId"].is_string() => {
                return (
                    id,
                    self.views
                        .request(self, "queue.start", &message, cancel)
                        .await,
                );
            }
            Some("turn.steer") => return (id, self.views.steer(self, &message, &cancel).await),
            Some("prompt.start" | "prompt.stop") => {
                return (id, self.views.prompt(self, &message, cancel).await);
            }
            Some(
                method @ ("turn.start"
                | "turn.interrupt"
                | "request.resolve"
                | "queue.add"
                | "queue.update"
                | "queue.start"
                | "queue.delete"
                | "queue.list"
                | "queue.move"
                | "queue.reorder"
                | "search.occurrences"
                | "task.read"
                | "task.rename"
                | "task.pin"
                | "task.archive"
                | "task.unarchive"
                | "task.delete"
                | "task.fork"
                | "command-output.read"
                | "task.retain"
                | "task.release"
                | "session.unsubscribe"
                | "session.memory"
                | "session.rewind"
                | "session.goal.control"
                | "session.state.read"
                | "session.config.read"
                | "session.config.write"),
            ) => return (id, self.views.request(self, method, &message, cancel).await),
            // 宿主协议保留这些拒绝项。单项后台取消不能改为中断整个回合。
            Some(
                "project.skills"
                | "session.stop"
                | "session.background.cancel"
                | "session.mcp"
                | "session.reload"
                | "session.terminals"
                | "session.terminate"
                | "session.compact"
                | "session.review"
                | "session.feedback",
            ) => return (id, Err("ACP_HOST_REQUEST_FAILED")),
            Some(method @ "attachment.export") => {
                match self.views.request(self, method, &message, cancel).await {
                    Ok(Value::Null) => return (id, Err("ATTACHMENT_NOT_FOUND")),
                    result => return (id, result),
                }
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
        mut failures: mpsc::Receiver<&'static str>,
        releases: mpsc::Receiver<()>,
        mut sessions: mpsc::Receiver<crate::agents::SessionJob>,
        mut deletions: mpsc::Receiver<Value>,
        mut titles: mpsc::Receiver<crate::task::Title>,
        mut probes: mpsc::Receiver<crate::agents::SnapshotProbe>,
    ) -> Status {
        let mut active = FuturesUnordered::new();
        let mut live = FuturesUnordered::new();
        let mut deleting = FuturesUnordered::new();
        let mut naming = FuturesUnordered::new();
        let mut input = BufReader::new(tokio::io::stdin());
        let mut line = Vec::new();

        let mut jobs = FuturesUnordered::new();
        let maintenance = crate::task::maintain(self, releases);
        tokio::pin!(maintenance);
        let idle = self.views.expire_idle(self);
        tokio::pin!(idle);
        let prepare = self.agents.prepare(self);
        tokio::pin!(prepare);
        let mut prepared = false;
        let mut rejected = None;
        loop {
            // read_until 可被完成的请求打断，已读部分仍计入本帧预算，LF 自身不计入。
            let mut reader = (&mut input).take((BUDGET + 1 - line.len()) as u64);
            tokio::select! {
                biased;
                Some(reason) = failures.recv() => return Err(reason),
                // 超额请求也会产生回执。最多挂起一个编号，暂停继续读入，仍推进已接收的任务和写端。
                _ = self.wait_reply(), if rejected.is_some() => {
                    self.send(json!({"id":rejected.take(),"error":"ACP_HOST_CAPACITY"}))?;
                    continue;
                }
                Some((id, result, responded)) = jobs.next(), if !jobs.is_empty() => {
                    let result: Result<Value, &str> = result;
                    if responded && result.is_ok(){continue;}
                    self.complete(id,result)?;
                    continue;
                }
                // SDK 连接需要持续轮询，但空闲会话不占前台请求名额和 Agent 身份锁。
                // 原生清理失败不回滚目录删除。限制短连接数，避免批量删除耗尽进程。
                Some(_)=deleting.next(), if !deleting.is_empty()=>continue,
                Some(task)=deletions.recv(), if deleting.len()<2=>{
                    deleting.push(async move {
                        self.agents.manage_session(self, &task, crate::agents::SessionEdit::Delete, &CancellationToken::new()).await
                    });
                    continue;
                }
                // 首发命名不占用聊天请求名额。饱和时保留目录预览，避免积压用户正文。
                Some(_)=naming.next(), if !naming.is_empty()=>continue,
                // 自动命名最多占一个生成名额，为用户主动发起的辅助生成保留另一个。
                Some(title)=titles.recv(), if naming.is_empty()=>{
                    naming.push(title.run(self));
                    continue;
                }
                Some(())=live.next(), if !live.is_empty()=>continue,
                Some(session)=sessions.recv()=>{live.push(session.run(self));continue;}
                // 快照就绪后允许原连接继续拉取历史目录。仍在同一事件循环推进，EOF 一并回收子进程。
                Some(())=active.next(), if !active.is_empty()=>continue,
                Some(probe)=probes.recv(), if active.len()<32=>{
                    active.push(probe.run(self));
                    continue;
                }
                _ = &mut maintenance => return Err(WORKER_CLOSED),
                _ = &mut idle => return Err(WORKER_CLOSED),
                _ = &mut prepare, if !prepared => { prepared=true; continue; }
                read = reader.read_until(b'\n', &mut line), if rejected.is_none() => read.map_err(|_| "ACP_HOST_STDIN_FAILED")?,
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
            codexly_service::acp_transport::clear_frame(&mut line);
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
                if frame["method"] == "host.pending" {
                    // 在事件循环里取同一时刻的状态。请求发出回执后仍可能正在续发队列、
                    // 写回历史或处理子任务，单看 requests 和任务目录都会漏掉这些工作。
                    let pending = !jobs.is_empty()
                        || !deleting.is_empty()
                        || !deletions.is_empty()
                        || !naming.is_empty()
                        || !titles.is_empty()
                        || !active.is_empty()
                        || !probes.is_empty()
                        || !self.catalog.borrow().is_empty()
                        || self.views.has_pending_work();
                    self.send(json!({"id":id,"result":pending}))?;
                    continue;
                }
                // 已响应的回合与快照修复仍由事件循环驱动，单独限制总量，避免挤占前台审批和中断名额。
                let control = is_control(&frame["method"]);
                let limit = if control {
                    CONTROL_REQUESTS
                } else {
                    MAX_REQUESTS
                };
                if self
                    .requests
                    .borrow()
                    .values()
                    .filter(|(_, _, c)| *c == control)
                    .count()
                    >= limit
                    || jobs.len() >= MAX_REQUESTS + CONTROL_REQUESTS + self.sessions.max_capacity()
                {
                    rejected = Some(id);
                    continue;
                }
                let cancel = CancellationToken::new();
                self.requests.borrow_mut().insert(
                    id,
                    (cancel.clone(), frame["method"] == "task.read", control),
                );
                jobs.push(async move {
                    let turn = (frame["method"] == "turn.steer"
                        && frame["params"]["queuedSubmissionId"].is_string())
                        || matches!(
                            frame["method"].as_str(),
                            Some(
                                "turn.start"
                                    | "prompt.start"
                                    | "queue.add"
                                    | "queue.update"
                                    | "queue.delete"
                                    | "queue.start"
                            )
                        );
                    let snapshot = frame["method"] == "task.read";
                    let (_, result) = self.dispatch(id, frame, cancel).await;
                    // 快照在采集之前已等待，采集后不能让事件越过检查点。其他普通读取在这里让出主循环。
                    if control || ((snapshot || turn) && result.is_err()) {
                        self.wait_reply().await;
                    } else if !snapshot && !turn {
                        self.wait_output().await;
                    }
                    // 正常 task.read 返回快照对象。已提前交付的快照只返回空值，不能再次消费复用后的编号。
                    let responded = turn || (snapshot && matches!(result, Ok(Value::Null)));
                    (id, result, responded)
                });
            }
        }
    }
}

pub async fn run(directory: std::path::PathBuf, application: Option<std::path::PathBuf>) -> Status {
    let _runtime_lease = crate::agents::runtime_lease(&directory);
    let (output, mut frames) = mpsc::channel(OUTPUT_FRAMES);
    // 内层操作可能将失败转为普通请求错误。保留首个致命原因，退出时只输出固定诊断码。
    let (failed, failures) = mpsc::channel(1);
    let queued = Rc::new(Cell::new(0));
    let drained = Rc::new(tokio::sync::Notify::new());
    let (probes, pending) = mpsc::channel(32);
    let (maintenance, releases) = mpsc::channel(1);
    // 只在启动时查询有效并行度。空闲缓存按原预算回收，忙时每个可用核心允许多保留一个会话。
    let parallelism = std::thread::available_parallelism().map_or(1, usize::from);
    let capacity = (crate::agents::WARM_SESSIONS + parallelism).min(MAX_REQUESTS);
    let (observations, observed) = mpsc::channel(capacity);
    let (sessions, session_jobs) = mpsc::channel(capacity);
    let (deletions, delete_jobs) = mpsc::channel(32);
    let (titles, title_jobs) = mpsc::channel(2);
    let host = Host {
        cold_searches: tokio::sync::Semaphore::new(4),
        deletions,
        titles,
        sessions,
        observations,
        maintenance,
        views: Default::default(),
        probes,
        agents: crate::agents::Catalog::new(directory, application),
        output,
        queued: queued.clone(),
        drained: drained.clone(),
        failed,
        next: Cell::new(1),
        catalog: RefCell::default(),
        requests: Default::default(),
    };
    let writer = async {
        let mut batch = Vec::new();
        let mut stdout = tokio::io::BufWriter::with_capacity(64 * 1024, tokio::io::stdout());
        while frames.recv_many(&mut batch, 64).await != 0 {
            // 只合并已就绪的整帧，不等下一条或定时器。刷新完成前仍计入输出预算。
            let mut written = 0;
            for frame in &batch {
                written += frame.bytes.len();
                stdout
                    .write_all(&frame.bytes)
                    .await
                    .map_err(|_| WRITE_FAILED)?;
            }
            stdout.flush().await.map_err(|_| WRITE_FAILED)?;
            for frame in batch.drain(..) {
                if let Some(sent) = frame.written {
                    let _ = sent.send(());
                }
            }
            queued.set(queued.get() - written);
            drained.notify_waiters();
        }
        Ok(())
    };
    // 父进程暂停读取时由有界队列向上游施加背压，保留写入进度和已接受的回合。
    // 管道出错仍立即退出。只有 stdin 正常 EOF 后才限时排空剩余帧，避免关停挂起。
    tokio::pin!(writer);
    tokio::select! {
        result = &mut writer => return result,
        result = host.listen(failures, releases, session_jobs, delete_jobs, title_jobs, pending) => result?,
        _ = host.agents.learn(&host, observed) => return Err(WORKER_CLOSED),
    }
    drop(host);
    timeout(Duration::from_secs(45), writer)
        .await
        .map_err(|_| "ACP_HOST_TRANSPORT_STDOUT_DRAIN_TIMED_OUT")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_budget_includes_newline_and_never_acknowledges_a_rejected_snapshot() {
        let reply = json!({"id":7,"snapshotProjectId":"p","result":{"turns":["正文".repeat(64)]}});
        let len = serde_json::to_vec(&reply).unwrap().len();
        let ordinary = frame(json!({"id":8,"result":"x".repeat(1024)}), 512).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&ordinary).unwrap(),
            json!({"id":8,"error":"ACP_HOST_REQUEST_FAILED"})
        );
        let accepted = frame(reply.clone(), len + 1).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&accepted).unwrap(), reply);
        let rejected = frame(reply, len).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&rejected).unwrap(),
            json!({"id":7,"error":"ACP_HOST_REQUEST_FAILED"})
        );
    }

    #[test]
    fn oversized_catalog_call_fails_before_enqueue() {
        let call = json!({"catalogId":1,"operation":"acp.queue","payload":"x".repeat(512)});
        assert!(frame(call, 512).is_err());
    }
}
