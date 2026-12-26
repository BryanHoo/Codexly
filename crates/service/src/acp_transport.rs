use crate::local_catalog::LocalCatalog;
use serde_json::Value;
use std::time::Duration;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot},
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;

type Reply = oneshot::Sender<Result<Value, String>>;

pub const MAX_FRAME: usize = 8 * 1024 * 1024;
pub const MAX_REQUESTS: usize = 32;
pub const CONTROL_REQUESTS: usize = 4;

pub fn is_control(method: &Value) -> bool {
    matches!(
        method.as_str(),
        Some("turn.interrupt" | "prompt.stop" | "request.resolve" | "session.background.cancel")
    )
}

pub struct Outbound {
    bytes: Vec<u8>,
    deadline: Instant,
    written: oneshot::Sender<()>,
    _budget: Option<OwnedSemaphorePermit>,
}
/// 请求、写入和断连共用同一个生命周期；短锁中不执行 I/O 或 await。
pub struct Transport {
    pub link: Arc<crate::acp_link::AcpLink>,
    pub stopped: CancellationToken,
    pending: Mutex<HashMap<u64, Reply>>,
    next_id: AtomicU64,
    writer: mpsc::Sender<Outbound>,
    write_budget: Arc<Semaphore>,
    max_frame: usize,
    pub inbound_budget: Arc<Semaphore>,
    report: fn(bool, &str, usize),
}

impl Transport {
    pub fn new(
        link: Arc<crate::acp_link::AcpLink>,
        max_frame: usize,
        queue_bytes: usize,
        report: fn(bool, &str, usize),
    ) -> (Arc<Self>, mpsc::Receiver<Outbound>) {
        let (writer, receiver) = mpsc::channel(2 * (MAX_REQUESTS + CONTROL_REQUESTS) + 1);
        (
            Arc::new(Self {
                link,
                stopped: CancellationToken::new(),
                pending: Mutex::default(),
                next_id: AtomicU64::new(1),
                writer,
                write_budget: Arc::new(Semaphore::new(max_frame)),
                max_frame,
                inbound_budget: Arc::new(Semaphore::new(queue_bytes)),
                report,
            }),
            receiver,
        )
    }

    /// 任一管道或子进程失效时停止整条传输，等待所有读写任务释放管道后回收进程树。
    pub async fn supervise(
        &self,
        mut tasks: tokio::task::JoinSet<()>,
        mut catalog: tokio::task::JoinHandle<()>,
        mut child: tokio::process::Child,
        process_guard: crate::acp_process::ProcessGuard,
    ) {
        let catalog_joined = tokio::select! {
            biased;
            _ = self.stopped.cancelled() => false,
            result = child.wait() => {
                if result.is_ok() {
                    // 通常 EOF 会紧接退出到达。给 reader 一个短窗口投递已写出的最后一帧，
                    // 即使孙进程继承管道不产生 EOF，也要结束失效宿主。
                    let _ = tokio::time::timeout(
                        Duration::from_millis(500), self.stopped.cancelled()
                    ).await;
                    self.fail("ACP host process exited");
                } else {
                    self.fail("ACP host process wait failed");
                }
                false
            },
            result = &mut catalog => {
                self.fail(if result.is_err() {
                    "ACP host catalog worker crashed"
                } else {
                    "ACP host catalog worker stopped"
                });
                true
            },
            worker = tasks.join_next() => {
                self.fail(if worker.is_some_and(|result| result.is_err()) {
                    "ACP host worker crashed"
                } else {
                    "ACP host worker stopped"
                });
                false
            },
        };
        tasks.abort_all();
        while tasks.join_next().await.is_some() {}
        process_guard.shutdown(&mut child).await;
        if !catalog_joined {
            // 已提交给阻塞池的 SQLite 写入仍会执行。等它完成再恢复，避免旧写入覆盖恢复后的状态。
            let _ = catalog.await;
        }
    }

    pub fn fail(&self, reason: &'static str) {
        self.stop(reason, true);
    }

    pub fn close(&self, reason: &'static str) {
        self.stop(reason, false);
    }

    fn stop(&self, reason: &'static str, failed: bool) {
        // 先持有登记锁再取消，确保并发新请求不会落入 drain 之后的空隙。
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if self.stopped.is_cancelled() {
            return;
        }
        self.stopped.cancel();
        self.link.disconnected();
        let pending_count = pending.len();
        for (_, sender) in pending.drain() {
            let _ = sender.send(Err(reason.to_owned()));
        }
        drop(pending);
        (self.report)(failed, reason, pending_count);
    }

    pub fn respond(&self, message: Value) {
        if let Some(id) = message["id"].as_u64()
            && let Some(sender) = self
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id)
        {
            let _ = sender.send(Ok(message));
        }
    }

    pub async fn write(&self, message: &Value, deadline: Instant) -> Result<(), String> {
        // 先计算有限长度并取得字节许可，再分配序列化缓冲，避免排队者在队列外各留一份大帧。
        let mut length = FrameLength(1, self.max_frame);
        let rejected;
        let message = if serde_json::to_writer(&mut length, message).is_err() {
            // 超大目录回执只拒绝对应调用，不能让已排队的其他会话一同断线。
            let id = message["catalogId"]
                .as_u64()
                .ok_or("ACP frame exceeds transport budget")?;
            rejected =
                serde_json::json!({"catalogId":id,"error":"ACP frame exceeds transport budget"});
            length = FrameLength(1, self.max_frame);
            serde_json::to_writer(&mut length, &rejected)
                .map_err(|_| "ACP frame exceeds transport budget")?;
            &rejected
        } else {
            message
        };
        let operation = async {
            let budget = Arc::clone(&self.write_budget)
                .acquire_many_owned(length.0 as u32)
                .await
                .map_err(|_| "ACP host closed")?;
            let mut bytes = Vec::with_capacity(length.0);
            serde_json::to_writer(&mut bytes, message).map_err(|_| "ACP frame encoding failed")?;
            bytes.push(b'\n');
            let (written, received) = oneshot::channel();
            self.writer
                .send(Outbound {
                    bytes,
                    deadline,
                    written,
                    _budget: Some(budget),
                })
                .await
                .map_err(|_| "ACP host closed")?;
            received.await.map_err(|_| "ACP host write failed")
        };
        tokio::select! {
            biased;
            _ = self.stopped.cancelled() => Err("ACP host disconnected".into()),
            result = timeout_at(deadline, operation) => match result {
                Ok(result) => result.map_err(str::to_owned),
                Err(_) => { self.fail("ACP host write deadline exceeded"); Err("ACP host request timed out".into()) }
            }
        }
    }

    pub async fn request(&self, mut message: Value, deadline: Instant) -> Result<Value, String> {
        // 等待期间不分配编号、写队列和回执。撤销等待不会发出请求，审批与停止独享名额。
        let _slot = tokio::select! {
            biased;
            _ = self.stopped.cancelled() => return Err("ACP host disconnected".into()),
            slot = timeout_at(deadline, self.link.slot(&message)) => slot
                .map_err(|_| "ACP host request timed out")?
                .map_err(|_| "ACP host closed")?,
        };
        // 每个可取消请求预留一个队列位置。控制帧只有数字 ID，不争用可能被大帧耗尽的字节额度。
        let cancel = if message["method"]
            .as_str()
            .is_some_and(crate::acp_link::cancel_on_drop)
        {
            Some(tokio::select! {
                biased;
                _ = self.stopped.cancelled() => return Err("ACP host disconnected".into()),
                slot = timeout_at(deadline, self.writer.reserve()) => slot
                    .map_err(|_| "ACP host request timed out")?
                    .map_err(|_| "ACP host closed")?,
            })
        } else {
            None
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if self.stopped.is_cancelled() {
                return Err("ACP host disconnected".into());
            }
            pending.insert(id, sender);
        }
        // 外部调用取消时也移除 sender，不能把取消的请求永久计入容量。
        let _registration = Registration {
            transport: self,
            id,
            cancel,
        };
        let operation = async {
            message["id"] = id.into();
            self.write(&message, deadline).await?;
            drop(message);
            receiver.await.map_err(|_| "ACP host closed".to_owned())?
        };
        timeout_at(deadline, operation)
            .await
            .map_err(|_| "ACP host request timed out".to_owned())?
    }
}

struct FrameLength(usize, usize);
impl std::io::Write for FrameLength {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.1.saturating_sub(self.0) {
            return Err(std::io::Error::other("frame budget exceeded"));
        }
        self.0 += bytes.len();
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Registration<'a> {
    transport: &'a Transport,
    id: u64,
    cancel: Option<mpsc::Permit<'a, Outbound>>,
}
impl Drop for Registration<'_> {
    fn drop(&mut self) {
        let pending = self
            .transport
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id)
            .is_some();
        if pending
            && !self.transport.stopped.is_cancelled()
            && let Some(permit) = self.cancel.take()
        {
            let (written, _) = oneshot::channel();
            permit.send(Outbound {
                bytes: format!("{{\"cancelId\":{}}}\n", self.id).into_bytes(),
                deadline: Instant::now() + Duration::from_secs(1),
                written,
                _budget: None,
            });
        }
    }
}

/// 唯一 writer 保证帧不交错；部分写入超时意味着帧边界已不可信，必须断开整条传输。
pub async fn writer_loop<W: AsyncWrite + Unpin>(
    mut writer: W,
    mut receiver: mpsc::Receiver<Outbound>,
    transport: Arc<Transport>,
) {
    loop {
        let frame = tokio::select! {
            _ = transport.stopped.cancelled() => return,
            frame = receiver.recv() => match frame { Some(frame) => frame, None => return },
        };
        let result = tokio::select! {
            biased;
            _ = transport.stopped.cancelled() => return,
            result = timeout_at(frame.deadline, writer.write_all(&frame.bytes)) => result,
        };
        match result {
            Ok(Ok(())) => {}
            Ok(Err(_)) => {
                transport.fail("ACP host stdin write failed");
                return;
            }
            Err(_) => {
                transport.fail("ACP host stdin write deadline exceeded");
                return;
            }
        }
        let _ = frame.written.send(());
    }
}

/// 连续大帧复用分配，恢复小消息后释放附件和历史快照撑大的缓冲区。
pub fn clear_frame(line: &mut Vec<u8>) {
    let release = line.capacity() > 256 * 1024 && line.len() < 64 * 1024;
    line.clear();
    if release {
        line.shrink_to(8192);
    }
}

/// 按行限制原始帧长度，超限或截断均不能继续解释后续字节。
pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    line: &mut Vec<u8>,
    limit: usize,
) -> Result<Value, &'static str> {
    clear_frame(line);
    let size = reader
        .take((limit + 1) as u64)
        .read_until(b'\n', line)
        .await
        .map_err(|_| "ACP host stdout read failed")?;
    if size == 0 {
        return Err("ACP host stdout closed");
    }
    if size > limit {
        return Err("ACP host stdout frame budget exceeded");
    }
    if line.last() != Some(&b'\n') {
        return Err("ACP host truncated stdout frame");
    }

    serde_json::from_slice(line).map_err(|_| "ACP host invalid stdout JSON")
}

pub struct Routed {
    pub message: Value,
    pub _budget: OwnedSemaphorePermit,
}

pub fn reserve_frame(
    message: Value,
    size: usize,
    transport: &Transport,
) -> Result<Routed, &'static str> {
    let budget = Arc::clone(&transport.inbound_budget)
        .try_acquire_many_owned(size as u32)
        .map_err(|_| "ACP host inbound byte budget exceeded")?;
    Ok(Routed {
        message,
        _budget: budget,
    })
}

pub async fn catalog_loop(
    mut receiver: mpsc::Receiver<Routed>,
    catalog: LocalCatalog,
    transport: Arc<Transport>,
) {
    loop {
        let frame = tokio::select! {
            biased;
            _ = transport.stopped.cancelled() => return,
            frame = receiver.recv() => frame,
        };
        let Some(frame) = frame else { return };
        let response = catalog.acp_response(frame.message).await;
        if transport
            .write(&response, Instant::now() + Duration::from_secs(30))
            .await
            .is_err()
        {
            transport.fail("ACP catalog reply delivery failed");
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn large_frames_reuse_storage_until_small_messages_resume() {
        let mut line = vec![0; 1024 * 1024];
        clear_frame(&mut line);
        assert!(line.is_empty() && line.capacity() >= 1024 * 1024);
        line.extend_from_slice(b"{}\n");
        clear_frame(&mut line);
        assert!(line.is_empty() && line.capacity() < 1024 * 1024);
    }

    #[tokio::test]
    async fn stopped_catalog_worker_should_finish_accepted_write_and_skip_queued_write() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        let (transport, _writes) = Transport::new(Arc::default(), 4096, 4096, |_, _, _| {});
        let (sender, receiver) = mpsc::channel(2);
        for id in ["accepted", "queued"] {
            let frame = json!({
                "catalogId":1, "operation":"task.put",
                "payload":{"id":id,"provider":"codex","title":id,"cwd":root.path(),
                    "updatedAt":1,"pinned":false,"archived":false,"status":"active"}
            });
            sender
                .try_send(reserve_frame(frame, 512, &transport).unwrap())
                .unwrap_or_else(|_| panic!("catalog test queue is full"));
        }
        let mut worker = std::pin::pin!(catalog_loop(receiver, catalog.clone(), transport.clone()));
        // 先轮询一次，让第一帧进入阻塞池。保持回复通道打开，模拟宿主断开时仍有排队帧。
        tokio::select! {
            biased;
            _ = &mut worker => panic!("catalog worker stopped before shutdown"),
            () = std::future::ready(()) => {}
        }
        transport.close("test shutdown");
        tokio::time::timeout(Duration::from_secs(5), worker)
            .await
            .unwrap();
        let accepted = catalog
            .call("task.read", json!({"id":"accepted"}))
            .await
            .unwrap();
        let queued = catalog
            .call("task.read", json!({"id":"queued"}))
            .await
            .unwrap();
        assert_eq!(accepted["status"], "active");
        assert!(queued.is_null());
    }

    #[tokio::test]
    async fn saturation_waits_and_keeps_interrupts_available() {
        let (transport, mut writes) = Transport::new(Arc::default(), 16384, 16384, |_, _, _| {});
        let start = |method: &'static str| {
            let transport = transport.clone();
            tokio::spawn(async move {
                transport
                    .request(
                        json!({"method":method}),
                        Instant::now() + Duration::from_secs(2),
                    )
                    .await
            })
        };
        let mut reads = Vec::new();
        for _ in 0..32 {
            reads.push(start("task.read"));
            writes.recv().await.unwrap().written.send(()).unwrap();
        }
        let waiting = start("task.read");
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        let stop = start("turn.interrupt");
        let next = writes.recv().await.unwrap();
        let msg: Value = serde_json::from_slice(&next.bytes).unwrap();
        assert_eq!(msg["method"], "turn.interrupt");
        next.written.send(()).unwrap();
        transport.respond(msg);
        stop.await.unwrap().unwrap();
        transport.respond(json!({"id":1}));
        reads.remove(0).await.unwrap().unwrap();
        let next = writes.recv().await.unwrap();
        let msg: Value = serde_json::from_slice(&next.bytes).unwrap();
        assert_eq!(msg["method"], "task.read");
        next.written.send(()).unwrap();
        transport.respond(msg);
        waiting.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn oversized_frames_do_not_disconnect_unrelated_tasks() {
        let (transport, mut writes) = Transport::new(Arc::default(), 128, 128, |_, _, _| {});
        let deadline = Instant::now() + Duration::from_secs(2);
        let body = "\n".repeat(90);
        assert!(
            transport
                .write(&json!({"id":1,"params":body}), deadline)
                .await
                .is_err()
        );
        let reply = json!({"catalogId":2,"result":body});
        let (sent, ()) = tokio::join!(transport.write(&reply, deadline), async {
            let next = writes.recv().await.unwrap();
            let msg: Value = serde_json::from_slice(&next.bytes).unwrap();
            assert_eq!(msg["catalogId"], 2);
            assert!(msg["error"].is_string());
            next.written.send(()).unwrap();
        });
        sent.unwrap();
        assert!(!transport.stopped.is_cancelled());
    }

    #[tokio::test]
    async fn cancellation_survives_exhausted_write_budget() {
        let message = json!({"method":"task.read"});
        let limit = json!({"id":1,"method":"task.read"}).to_string().len() + 1;
        let (transport, mut writes) = Transport::new(Arc::default(), limit, limit, |_, _, _| {});
        let request = tokio::spawn(async move {
            transport
                .request(message, Instant::now() + Duration::from_secs(5))
                .await
        });
        // 保留原帧，模拟 stdin 尚未写完且全部字节额度已用尽。
        let frame = writes.recv().await.unwrap();
        request.abort();
        let _ = request.await;
        let cancel = writes.recv().await.expect("missing cancellation");
        assert_eq!(
            serde_json::from_slice::<Value>(&cancel.bytes).unwrap()["cancelId"],
            serde_json::from_slice::<Value>(&frame.bytes).unwrap()["id"]
        );
    }
}
