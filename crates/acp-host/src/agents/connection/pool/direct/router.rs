//! 每个线程只有一个有界收件箱。读管道只分派帧，慢视图、授权和磁盘写入都不会阻塞其他线程的 RPC。
use super::*;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub(super) struct Frame {
    pub message: Value,
    _permit: OwnedSemaphorePermit,
}

#[derive(Clone)]
pub(super) struct Router {
    routes: Arc<Mutex<Registry>>,
    pub(super) replies: mpsc::Sender<Value>,
    budget: Arc<Semaphore>,
}

#[derive(Default)]
struct Registry {
    roots: HashMap<String, mpsc::Sender<Frame>>,
    children: HashMap<String, String>,
}

impl Registry {
    // 与通知分派同步登记。子线程在父工具回执之前就可能发出审批，等消费者读到卡片时再登记会漏帧。
    fn child(&mut self, parent: &str, id: &str) {
        if parent == id || self.roots.contains_key(id) || self.children.contains_key(id) {
            return;
        }
        let root = self.children.get(parent).map_or(parent, String::as_str);
        if self.roots.contains_key(root)
            && self.children.values().filter(|s| *s == root).count() < 512
        {
            self.children.insert(id.into(), root.into());
        }
    }
    fn remove(&mut self, root: &str) {
        self.roots.remove(root);
        self.children.retain(|_, v| v != root);
    }
}

pub(super) struct Inbox {
    pub id: String,
    pub events: mpsc::Receiver<Frame>,
    pub(super) router: Router,
    pub(super) pending: interaction::Pending,
}

impl Drop for Inbox {
    fn drop(&mut self) {
        if let Ok(mut routes) = self.router.routes.lock() {
            routes.remove(&self.id);
        }
    }
}

impl Router {
    pub fn new(replies: mpsc::Sender<Value>) -> Self {
        Self {
            routes: Arc::default(),
            replies,
            budget: Arc::new(Semaphore::new(64 * 1024 * 1024)),
        }
    }

    pub fn attach(&self, id: &str) -> Result<Inbox> {
        let mut routes = self.routes.lock().map_err(|_| FAILED)?;
        if routes.roots.contains_key(id) || routes.children.contains_key(id) {
            return Err(FAILED);
        }
        let (tx, events) = mpsc::channel(2048);
        routes.roots.insert(id.to_owned(), tx);
        Ok(Inbox {
            id: id.to_owned(),
            events,
            router: self.clone(),
            pending: Default::default(),
        })
    }

    pub fn dispatch(&self, frame: Value, bytes: usize) -> Result<()> {
        let request = frame.get("id").cloned();
        let id = frame["params"]["threadId"]
            .as_str()
            .or_else(|| frame["params"]["thread"]["id"].as_str());
        if let Some(id) = id.map(str::to_owned) {
            let mut routes = self.routes.lock().map_err(|_| FAILED)?;
            if request.is_none() {
                let p = &frame["params"];
                match frame["method"].as_str() {
                    Some("thread/started") => {
                        if let Some(parent) = subagents::parent(&p["thread"]) {
                            routes.child(parent, &id);
                        }
                    }
                    Some("item/started" | "item/completed") => {
                        let item = &p["item"];
                        if item["type"] == "collabAgentToolCall"
                            && item["tool"] == "spawnAgent"
                            && item["senderThreadId"] == id
                        {
                            for child in subagents::receivers(item) {
                                routes.child(&id, child);
                            }
                        }
                    }
                    _ => (),
                }
            }
            let root = routes.children.get(&id).unwrap_or(&id);
            if let Some(sender) = routes.roots.get(root) {
                if let Ok(permit) = self
                    .budget
                    .clone()
                    .try_acquire_many_owned(bytes.try_into().map_err(|_| FAILED)?)
                    && sender
                        .try_send(Frame {
                            message: frame,
                            _permit: permit,
                        })
                        .is_ok()
                {
                    return Ok(());
                }
                // 不能丢失中间的内容再宣布成功。队列溢出仅让对应线程断流并走历史恢复。
                let root = root.clone();
                routes.remove(&root);
            }
        }
        if let Some(id) = request {
            self.replies
                .try_send(json!({"id":id,"error":{"code":-32601,"message":"Unsupported request"}}))
                .map_err(|_| FAILED)?;
        }
        Ok(())
    }
}

impl Inbox {
    pub fn reject(&self, frame: &Value) -> Result<()> {
        if let Some(id) = frame.get("id") {
            self.router
                .replies
                .try_send(json!({"id":id,"error":{"code":-32601,"message":"Unsupported request"}}))
                .map_err(|_| FAILED)?;
        }
        Ok(())
    }
    pub async fn close(&mut self, client: &Client) -> Result<()> {
        let close = async {
            let reply = client
                .request("thread/unsubscribe", json!({"threadId":self.id}))
                .await?;
            if reply["status"] != "unsubscribed" {
                return Err(FAILED);
            }
            // unsubscribe 只确认退订，closed 才意味着旧进程已经释放线程写锁。
            while let Some(frame) = self.events.recv().await {
                if frame.message["method"] == "thread/closed"
                    && frame.message["params"]["threadId"] == self.id
                {
                    return Ok(());
                }
            }
            Err(FAILED)
        };
        timeout(Duration::from_secs(5), close)
            .await
            .map_err(|_| FAILED)?
    }
}
