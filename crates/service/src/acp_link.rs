//! 同一数据目录和协议代际内只允许一个 Rust 进程启动 ACP。对端只交换请求、响应和实时事件，
//! 不转发宿主的反向目录操作，也不把正文写入 SQLite 变更日志。
use crate::acp_transport::{CONTROL_REQUESTS, MAX_REQUESTS, is_control};
use codexly_daemon_client::socket;
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::{File, TryLockError},
    io,
    path::Path,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
    task::JoinSet,
    time::timeout,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const LIMIT: usize = 32 * 1024 * 1024;
// 双方在转发业务帧前确认宿主实现、协议和数据库代际。
const COMPATIBILITY: &[u8] = b"rust/acp-host/1/state-v2";
const HANDSHAKE: Duration = Duration::from_secs(3);
// 宿主使用 JS 安全整数。给转发请求独立编号，不能信任对端提供的请求 ID。
const REMOTE: u64 = 1 << 48;
type Frame = (Arc<[u8]>, OwnedSemaphorePermit);
struct Peer {
    tx: mpsc::Sender<Frame>,
    budget: Arc<Semaphore>,
    stop: CancellationToken,
}
impl Peer {
    fn new() -> (Arc<Self>, mpsc::Receiver<Frame>) {
        let (tx, rx) = mpsc::channel(128);
        (
            Arc::new(Self {
                tx,
                budget: Arc::new(Semaphore::new(LIMIT)),
                stop: CancellationToken::new(),
            }),
            rx,
        )
    }
    fn send(&self, bytes: Arc<[u8]>) -> io::Result<()> {
        // 慢端只断自己的连接。不可阻塞宿主 stdout，亦不可静默跳过中间增量。
        if bytes.len() <= LIMIT
            && let Ok(permit) = self
                .budget
                .clone()
                .try_acquire_many_owned(bytes.len() as u32)
            && self.tx.try_send((bytes, permit)).is_ok()
        {
            return Ok(());
        }
        self.stop.cancel();
        Err(io::ErrorKind::BrokenPipe.into())
    }
}
async fn write(mut out: impl AsyncWrite + Unpin, mut rx: mpsc::Receiver<Frame>) -> io::Result<()> {
    while let Some((data, _permit)) = rx.recv().await {
        out.write_u32(data.len() as u32).await?;
        out.write_all(&data).await?;
    }
    Ok(())
}
async fn read(input: &mut (impl AsyncRead + Unpin)) -> io::Result<Value> {
    let n = input.read_u32().await? as usize;
    if n == 0 || n > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; n];
    input.read_exact(&mut data).await?;
    Ok(serde_json::from_slice(&data)?)
}

/// 仅公布可安全撤销的 ACP 全局操作；配置写入不能据等待取消推断提交失败。
pub fn cancellable_acp_request(method: &str) -> bool {
    matches!(
        method,
        "agent.authenticate"
            | "agent.inspect"
            | "agent.quota"
            | "agents.list"
            | "agents.progress"
            | "settings.read"
            | "settings.preview"
            | "settings.cache.read"
            | "settings.cache.refresh"
            | "settings.snapshot.read"
            | "settings.snapshot.refresh"
            | "catalog.import"
            | "providers.list"
            | "application.generate"
    )
}

pub fn cancel_on_drop(method: &str) -> bool {
    cancellable_acp_request(method)
        || matches!(
            method,
            "search.occurrences"
                | "attachment.export"
                | "task.read"
                | "session.config.read"
                | "session.state.read"
                | "queue.list"
        )
}
pub(crate) struct RequestSlot {
    _request: OwnedSemaphorePermit,
    _reader: Option<OwnedSemaphorePermit>,
}

struct Pending {
    peer: Weak<Peer>,
    original: u64,
    cancellable: bool,
    slot: Option<RequestSlot>,
}
pub enum Route {
    Local(Value),
    Reply(Value),
}

struct OwnerLock(File);

impl Drop for OwnerLock {
    fn drop(&mut self) {
        // 并行启动的子进程可能暂时继承文件描述符，单靠关闭文件不能及时交接锁。
        // 恢复任务也持有 Arc，等最后一个使用者退出后再解锁，避免误清新宿主的任务。
        let _ = self.0.unlock();
    }
}

#[derive(Clone, Default)]
enum Role {
    #[default]
    Waiting,
    Owner(Weak<OwnerLock>),
    Client(mpsc::Sender<(Value, oneshot::Sender<Value>)>),
}
pub struct AcpLink {
    readers: Arc<Semaphore>,
    attachments: Arc<Semaphore>,
    requests: Arc<Semaphore>,
    controls: Arc<Semaphore>,
    role: watch::Sender<Role>,
    peers: Mutex<Vec<Weak<Peer>>>,
    pending: Mutex<HashMap<u64, Pending>>,
    next: AtomicU64,
}
impl Default for AcpLink {
    fn default() -> Self {
        let cores = std::thread::available_parallelism().map_or(1, usize::from);
        Self {
            readers: Arc::new(Semaphore::new(MAX_REQUESTS / 2)),
            attachments: Arc::new(Semaphore::new(
                cores.saturating_sub(1).clamp(2, MAX_REQUESTS / 4),
            )),
            requests: Arc::new(Semaphore::new(MAX_REQUESTS)),
            controls: Arc::new(Semaphore::new(CONTROL_REQUESTS)),
            role: watch::Sender::default(),
            peers: Mutex::default(),
            pending: Mutex::default(),
            next: AtomicU64::default(),
        }
    }
}

impl AcpLink {
    // 同一宿主的本机请求和跨进程转发共用名额，避免两个入口各自未满、合计却超出宿主容量。
    pub(crate) async fn slot(
        &self,
        request: &Value,
    ) -> Result<RequestSlot, tokio::sync::AcquireError> {
        // 先等各自的许可再占普通名额。日志长轮询和附件读盘相互独立，
        // 两者都繁忙时仍为任务发送、切换和其他操作保留至少四分之一的通道。
        let reader = match request["method"].as_str() {
            Some("command-output.read") => Some(self.readers.clone().acquire_owned().await?),
            Some("attachment.export") => Some(self.attachments.clone().acquire_owned().await?),
            _ => None,
        };
        let slots = if is_control(&request["method"]) {
            &self.controls
        } else {
            &self.requests
        };
        Ok(RequestSlot {
            _request: slots.clone().acquire_owned().await?,
            _reader: reader,
        })
    }

    pub fn is_owner(&self) -> bool {
        matches!(&*self.role.borrow(), Role::Owner(lock) if lock.upgrade().is_some())
    }

    /// 只有明确持有文件锁时才能本地执行。断线的请求返回未知，重选后不自动重放。
    pub async fn route(&self, request: Value) -> io::Result<Route> {
        let mut roles = self.role.subscribe();
        let role = timeout(HANDSHAKE, roles.wait_for(|r| !matches!(r, Role::Waiting)))
            .await?
            .map_err(io::Error::other)?
            .clone();
        let tx = match role {
            Role::Client(tx) => tx,
            // IPC 任务被中止时可能还保留 Owner 快照，文件锁才是本地执行的依据。
            Role::Owner(lock) if lock.upgrade().is_some() => return Ok(Route::Local(request)),
            _ => return Err(io::ErrorKind::BrokenPipe.into()),
        };
        let (reply, rx) = oneshot::channel();
        let _slot = self.slot(&request).await.map_err(io::Error::other)?;
        tx.send((request, reply))
            .await
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        Ok(Route::Reply(
            rx.await.map_err(|_| io::ErrorKind::BrokenPipe)?,
        ))
    }
    /// 严格按 stdout 次序转发，包括快照屏障。目标进程自行分配会话和序号。
    pub fn dispatch(&self, msg: &mut Value) -> bool {
        if msg["event"].is_object() && msg["projectId"].is_string() {
            let mut peers = self.peers.lock().unwrap();
            if !peers.is_empty() {
                let bytes: Arc<[u8]> = serde_json::to_vec(msg).expect("JSON value").into();
                peers.retain(|p| p.upgrade().is_some_and(|p| p.send(bytes.clone()).is_ok()));
            }
        } else if let Some(id) = msg["id"].as_u64().filter(|i| *i >= REMOTE) {
            if let Some(Pending { peer, original, .. }) = self.pending.lock().unwrap().remove(&id)
                && let Some(peer) = peer.upgrade()
            {
                msg["id"] = json!(original);
                let _ = peer.send(serde_json::to_vec(msg).expect("JSON value").into());
            }
            return true;
        }
        false
    }
    /// ACP 子进程退出时，持锁进程可能仍在服务。恢复必须早于下一次启动，
    /// 且阻塞线程结束前不能把文件锁交给另一端，否则可能清除新回合的运行标记。
    pub async fn recover_host_exit(
        &self,
        catalog: crate::local_catalog::LocalCatalog,
    ) -> io::Result<()> {
        let lock = match &*self.role.borrow() {
            Role::Owner(lock) => lock.upgrade(),
            _ => None,
        };
        let Some(lock) = lock else { return Ok(()) };
        tokio::task::spawn_blocking(move || {
            let _lock = lock;
            catalog.recover_interrupted_tasks()
        })
        .await?
        .map_err(io::Error::other)?;
        // 对端复用断线后的快照重同步，不能继续消费已经失效的回合增量。
        for peer in self.peers.lock().unwrap().iter().filter_map(Weak::upgrade) {
            peer.stop.cancel();
        }
        Ok(())
    }

    pub fn disconnected(&self) {
        for (
            _,
            Pending {
                peer, original: id, ..
            },
        ) in self.pending.lock().unwrap().drain()
        {
            if let Some(peer) = peer.upgrade() {
                let _ = peer.send(
                    json!({"id":id,"error":"ACP_HOST_DISCONNECTED"})
                        .to_string()
                        .into_bytes()
                        .into(),
                );
            }
        }
    }
    pub async fn start<F, G, H, I>(
        self: &Arc<Self>,
        root: &Path,
        forward: F,
        observe: G,
    ) -> io::Result<tokio::task::JoinHandle<()>>
    where
        F: Fn(Value) -> H + Send + Sync + 'static,
        H: Future<Output = io::Result<()>> + Send,
        G: Fn(Option<Value>) -> I + Send + Sync + 'static,
        I: Future<Output = Value> + Send,
    {
        let link = self.clone();
        let dir = root.to_owned();
        let mut ready = self.role.subscribe();
        let job = tokio::spawn(async move {
            let forward = Arc::new(forward);
            loop {
                let _ = link.connect(&dir, forward.clone(), &observe).await;
                // 已接通的流出现缺口，旧游标不再证明正文完整，要求两端重读快照。
                if matches!(link.role.send_replace(Role::Waiting), Role::Client(_)) {
                    observe(None).await;
                }
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
        });
        if !matches!(
            timeout(
                Duration::from_secs(5),
                ready.wait_for(|r| !matches!(r, Role::Waiting))
            )
            .await,
            Ok(Ok(_))
        ) {
            job.abort();
            return Err(io::Error::other(
                "ACP IPC unavailable，请检查其他 Codexly 实例是否已升级并使用兼容宿主",
            ));
        }
        Ok(job)
    }
    async fn connect<F, G, H, I>(
        self: &Arc<Self>,
        root: &Path,
        forward: Arc<F>,
        observe: &G,
    ) -> io::Result<()>
    where
        F: Fn(Value) -> H + Send + Sync + 'static,
        H: Future<Output = io::Result<()>> + Send,
        G: Fn(Option<Value>) -> I + Sync,
        I: Future<Output = Value> + Send,
    {
        // 启动阶段已通过 .acp-owner 排除旧宿主。此处仅在兼容的新版实例之间选主。
        let endpoint = root.join(".acp-endpoint-rust-v1-db2");
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join(".acp-owner-rust-v1-db2"))?;
        let lock = match lock.try_lock() {
            Ok(()) => OwnerLock(lock),
            Err(TryLockError::Error(e)) => return Err(e),
            Err(TryLockError::WouldBlock) => {
                let keys = keys(&endpoint)?;
                let mut stream = timeout(HANDSHAKE, socket::connect(keys[0])).await??;
                timeout(HANDSHAKE, async {
                    authenticate(&mut stream, keys[1]).await?;
                    stream.write_all(keys[2].as_bytes()).await?;
                    authenticate(&mut stream, keys[0]).await?;
                    check_compatibility(&mut stream).await
                })
                .await??;
                let (mut input, out) = tokio::io::split(stream);
                let (peer, rx) = Peer::new();
                let (tx, mut requests) = mpsc::channel(MAX_REQUESTS + CONTROL_REQUESTS);
                self.role.send_replace(Role::Client(tx));
                let mut pending = HashMap::<u64, oneshot::Sender<Value>>::new();
                let mut id = 0u64;
                let mut writer = std::pin::pin!(write(out, rx));
                loop {
                    // read_exact 不能在新请求抵达时取消，否则被拆分的帧会丢掉前缀。
                    let mut frame = std::pin::pin!(read(&mut input));
                    let msg = loop {
                        tokio::select! {
                            r=&mut writer=>return r,
                            item=requests.recv(), if pending.len()<MAX_REQUESTS+CONTROL_REQUESTS=>{
                                let (mut msg,reply)=item.ok_or(io::ErrorKind::BrokenPipe)?;
                                if reply.is_closed(){continue}
                                id+=1;
                                msg["id"]=json!(id);
                                peer.send(serde_json::to_vec(&msg)?.into())?;
                                pending.insert(id,reply);
                            }
                            // 等待方取消时立即回收名额。按连接重新映射 ID，不能取消其他调用者的请求。
                            dropped=std::future::poll_fn(|cx|{
                                for (id,reply) in &mut pending {
                                    if reply.poll_closed(cx).is_ready(){return std::task::Poll::Ready(*id)}
                                }
                                std::task::Poll::Pending
                            })=>{
                                pending.remove(&dropped);
                                peer.send(serde_json::to_vec(&json!({"cancelId":dropped}))?.into())?;
                            }
                            r=&mut frame=>break r?,
                        }
                    };
                    let msg = observe(Some(msg)).await;
                    if let Some(reply) = msg["id"].as_u64().and_then(|id| pending.remove(&id)) {
                        let _ = reply.send(msg);
                    }
                }
            }
        };
        // 只有拿到独占锁且尚未接受请求时，才能确定 active 全部来自上任宿主。
        // 锁随数据库操作一起移动，避免启动超时取消后，后台恢复误清新宿主的任务。
        let catalog = crate::local_catalog::LocalCatalog::at(root).map_err(io::Error::other)?;
        let lock =
            tokio::task::spawn_blocking(move || catalog.recover_interrupted_tasks().map(|()| lock))
                .await?
                .map_err(io::Error::other)?;
        let keys = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        let mut listener = socket::Listener::bind(keys[0])?;
        let mut tmp = crate::atomic_file::create(root)?;
        for key in keys {
            std::io::Write::write_all(&mut tmp, key.as_bytes())?;
        }
        crate::atomic_file::publish(tmp, &endpoint)?;
        let lock = Arc::new(lock);
        self.role.send_replace(Role::Owner(Arc::downgrade(&lock)));
        let mut tasks = JoinSet::new();
        loop {
            tokio::select! {
                Some(_)=tasks.join_next(),if !tasks.is_empty()=>(),
                accepted=listener.accept(),if tasks.len()<16=>{
                    let Ok(stream)=accepted else {
                        // 监听资源临时耗尽时仍然持有锁，不能让另外一个宿主启动。
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    };
                    let link=self.clone();
                    let forward=forward.clone();
                    tasks.spawn(async move {link.serve(stream,keys,forward).await});
                }
            }
        }
    }
    async fn serve<F, H>(
        &self,
        mut stream: impl AsyncRead + AsyncWrite + Unpin,
        keys: [Uuid; 3],
        forward: Arc<F>,
    ) -> io::Result<()>
    where
        F: Fn(Value) -> H,
        H: Future<Output = io::Result<()>>,
    {
        timeout(HANDSHAKE, async {
            stream.write_all(keys[1].as_bytes()).await?;
            authenticate(&mut stream, keys[2]).await?;
            stream.write_all(keys[0].as_bytes()).await?;
            check_compatibility(&mut stream).await
        })
        .await??;
        let (peer, rx) = Peer::new();
        let weak = Arc::downgrade(&peer);
        self.peers.lock().unwrap().push(weak.clone());
        let process = async {
            let (mut input, out) = tokio::io::split(stream);
            let receive = async {
                let mut waiting = FuturesUnordered::new();
                loop {
                    // 等名额时继续接收取消和交互请求。固定本次读帧，不能因另一个请求就绪丢失半帧。
                    let mut frame = std::pin::pin!(read(&mut input));
                    loop {
                        tokio::select! {
                            biased;
                            Some((request,slot)) = waiting.next() => {
                                let request: Value = request;
                                let slot: io::Result<RequestSlot> = slot;
                                let id = request["id"].as_u64().ok_or(io::ErrorKind::InvalidData)?;
                                // 已取消的排队请求不再送往宿主。已派发的回执先经 dispatch 再释放许可。
                                {
                                    let mut pending = self.pending.lock().unwrap();
                                    let Some(entry) = pending.get_mut(&id) else {continue};
                                    entry.slot = Some(slot?);
                                }
                                if forward(request).await.is_err() {
                                    self.dispatch(&mut json!({"id":id,"error":"ACP_HOST_UNAVAILABLE"}));
                                }
                            }
                            msg = &mut frame, if waiting.len() < MAX_REQUESTS + CONTROL_REQUESTS => {
                                if let Some(request) = self.map_request(msg?, &weak)? {
                                    if request["cancelId"].is_u64() {
                                        forward(request).await?;
                                    } else {
                                        waiting.push(async move {
                                            let slot = self.slot(&request).await.map_err(io::Error::other);
                                            (request,slot)
                                        });
                                    }
                                }
                                break;
                            }
                        }
                    }
                }
            };
            tokio::select! {r=receive=>r,r=write(out,rx)=>r,_=peer.stop.cancelled()=>Ok(())}
        };
        let result = process.await;
        self.pending
            .lock()
            .unwrap()
            .retain(|_, p| !p.peer.ptr_eq(&weak));
        self.peers.lock().unwrap().retain(|p| !p.ptr_eq(&weak));
        result
    }
    fn map_request(&self, mut msg: Value, peer: &Weak<Peer>) -> io::Result<Option<Value>> {
        let mut pending = self.pending.lock().unwrap();
        if let Some(cancel) = msg["cancelId"].as_u64() {
            let id = pending
                .iter()
                .find(|(_, p)| p.cancellable && p.peer.ptr_eq(peer) && p.original == cancel)
                .map(|(&id, _)| id);
            return Ok(id
                .filter(|id| pending.remove(id).is_some())
                .map(|id| json!({"cancelId":id})));
        }
        let original = msg["id"].as_u64().ok_or(io::ErrorKind::InvalidData)?;
        let method = msg["method"].as_str().ok_or(io::ErrorKind::InvalidData)?;
        if pending.values().filter(|p| p.peer.ptr_eq(peer)).count()
            >= MAX_REQUESTS + CONTROL_REQUESTS
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let id = REMOTE + self.next.fetch_add(1, Ordering::Relaxed);
        pending.insert(
            id,
            Pending {
                peer: peer.clone(),
                original,
                cancellable: cancel_on_drop(method),
                slot: None,
            },
        );
        drop(pending);
        // 仅透传协议字段，防止伪造目录应答和其他进程的取消帧。
        let mut request = json!({"id":id,"method":method});
        request["params"] = msg["params"].take();
        request["scope"] = msg["scope"].take();
        Ok(Some(request))
    }
}
async fn check_compatibility(stream: &mut (impl AsyncRead + AsyncWrite + Unpin)) -> io::Result<()> {
    stream.write_all(COMPATIBILITY).await?;
    let mut actual = [0; COMPATIBILITY.len()];
    stream.read_exact(&mut actual).await?;
    if actual != COMPATIBILITY {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

fn keys(path: &Path) -> io::Result<[Uuid; 3]> {
    let mut file = File::open(path)?;
    let mut result = [Uuid::nil(); 3];
    for id in &mut result {
        let mut bytes = [0; 16];
        std::io::Read::read_exact(&mut file, &mut bytes)?;
        *id = Uuid::from_bytes(bytes);
    }
    Ok(result)
}
async fn authenticate(stream: &mut (impl AsyncRead + Unpin), key: Uuid) -> io::Result<()> {
    let mut bytes = [0; 16];
    stream.read_exact(&mut bytes).await?;
    if key.as_bytes() != &bytes {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn handshake_rejects_an_incompatible_peer_before_forwarding() {
        let (mut left, mut right) = tokio::io::duplex(128);
        right.write_all(&[0; COMPATIBILITY.len()]).await.unwrap();
        assert_eq!(
            check_compatibility(&mut left).await.unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[tokio::test]
    async fn stopped_link_should_not_route_as_owner_after_lock_handoff() {
        let directory = tempfile::tempdir().unwrap();
        let start = async |link: &Arc<AcpLink>| {
            link.start(
                directory.path(),
                |_| async { Ok(()) },
                |_| async { Value::Null },
            )
            .await
        };
        let _owner = crate::app_data_migration::prepare(directory.path(), &[]).unwrap();
        let old = Arc::new(AcpLink::default());
        let first = start(&old).await.unwrap();
        // 模拟并行启动的子进程在 exec 前仍持有同一打开文件的描述符。
        #[cfg(unix)]
        let _inherited = match &*old.role.borrow() {
            Role::Owner(lock) => lock.upgrade().unwrap().0.try_clone().unwrap(),
            _ => panic!("expected the first link to own the lock"),
        };
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());

        let new = Arc::new(AcpLink::default());
        let second = start(&new).await.unwrap();
        assert!(new.is_owner());
        assert!(matches!(new.route(json!({})).await, Ok(Route::Local(_))));
        assert!(!old.is_owner());
        assert!(
            matches!(old.route(json!({})).await, Err(error) if error.kind() == io::ErrorKind::BrokenPipe)
        );
        second.abort();
        let _ = second.await;
    }

    #[test]
    fn cancellation_is_scoped_to_caller_and_excludes_writes() {
        let link = AcpLink::default();
        let (a, _) = Peer::new();
        let (b, _) = Peer::new();
        let route = |peer, msg| link.map_request(msg, &Arc::downgrade(peer)).unwrap();
        let data = json!({"id":1,"method":"task.read","catalogId":5});
        let first = route(&a, data.clone()).unwrap();
        let second = route(&b, data).unwrap();
        assert!(first.get("catalogId").is_none());
        assert_ne!(first["id"], second["id"]);
        assert_eq!(
            route(&b, json!({"cancelId":1})).unwrap()["cancelId"],
            second["id"]
        );
        assert!(route(&b, json!({"cancelId":1})).is_none());
        assert_eq!(
            route(&a, json!({"cancelId":1})).unwrap()["cancelId"],
            first["id"]
        );
        let preview = route(&a, json!({"id":3,"method":"attachment.export"})).unwrap();
        assert!(route(&b, json!({"cancelId":3})).is_none());
        assert_eq!(
            route(&a, json!({"cancelId":3})).unwrap()["cancelId"],
            preview["id"]
        );
        route(&b, json!({"id":2,"method":"prompt.start"}));
        assert!(route(&b, json!({"cancelId":2})).is_none());
    }
    #[tokio::test]
    async fn attachment_burst_leaves_room_for_foreground_actions() {
        let link = AcpLink::default();
        let preview = json!({"method":"attachment.export"});
        let mut reads = Vec::new();
        for _ in 0..=MAX_REQUESTS / 4 {
            tokio::select! {
                biased;
                read = link.slot(&preview) => reads.push(read.unwrap()),
                _ = std::future::ready(()) => break,
            }
        }
        assert!(!reads.is_empty() && reads.len() <= MAX_REQUESTS / 4);
        let mut pending = std::pin::pin!(link.slot(&preview));
        let prompt = json!({"method":"prompt.start"});
        tokio::select! {
            biased;
            _ = &mut pending => panic!("预览应排队"),
            result = link.slot(&prompt) => {result.unwrap();}
        }
        reads.pop();
        timeout(HANDSHAKE, pending).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn waiting_log_readers_leave_capacity_for_task_actions() {
        let link = AcpLink::default();
        let read = json!({"method":"command-output.read"});
        let mut readers = Vec::new();
        for _ in 0..16 {
            readers.push(link.slot(&read).await.unwrap());
        }
        let mut next = std::pin::pin!(link.slot(&read));
        let task = json!({"method":"task.read"});
        tokio::select! {
            biased;
            _ = &mut next => panic!("日志读取占用了前台名额"),
            result = link.slot(&task) => { result.unwrap(); }
        }
        readers.pop();
        timeout(HANDSHAKE, next).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn forwarded_reads_share_local_slots_without_blocking_interrupts() {
        let owner = Arc::new(AcpLink::default());
        let (server, mut client) = tokio::io::duplex(4096);
        let keys = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        let (tx, mut rx) = mpsc::channel(4);
        let forward = Arc::new(move |frame| {
            let tx = tx.clone();
            async move { tx.send(frame).await.map_err(io::Error::other) }
        });
        let blocked = owner
            .requests
            .acquire_many(MAX_REQUESTS as u32)
            .await
            .unwrap();
        let serve = owner.serve(server, keys, forward);
        let send = async |client: &mut tokio::io::DuplexStream, frame: Value| {
            let bytes = serde_json::to_vec(&frame).unwrap();
            client.write_u32(bytes.len() as u32).await.unwrap();
            client.write_all(&bytes).await.unwrap();
        };
        let exercise = async {
            authenticate(&mut client, keys[1]).await.unwrap();
            client.write_all(keys[2].as_bytes()).await.unwrap();
            authenticate(&mut client, keys[0]).await.unwrap();
            check_compatibility(&mut client).await.unwrap();
            send(&mut client, json!({"id":1,"method":"task.read"})).await;
            send(&mut client, json!({"id":2,"method":"turn.interrupt"})).await;
            let stop = rx.recv().await.unwrap();
            assert_eq!(stop["method"], "turn.interrupt");
            owner.dispatch(&mut json!({"id":stop["id"],"result":true}));
            assert_eq!(read(&mut client).await.unwrap()["id"], 2);
            drop(blocked);
            let task = rx.recv().await.unwrap();
            assert_eq!(task["method"], "task.read");
            owner.dispatch(&mut json!({"id":task["id"],"result":true}));
            assert_eq!(read(&mut client).await.unwrap()["id"], 1);
        };
        tokio::select! {
            result = serve => panic!("unexpected connection close {result:?}"),
            result = timeout(HANDSHAKE, exercise) => result.unwrap(),
        }
    }

    #[tokio::test]
    async fn rejects_bad_handshake_and_oversize_frame_before_reading_body() {
        let mut invalid = &[0u8; 16][..];
        assert_eq!(
            authenticate(&mut invalid, Uuid::new_v4())
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
        let size = (LIMIT as u32 + 1).to_be_bytes();
        assert_eq!(
            read(&mut &size[..]).await.unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
