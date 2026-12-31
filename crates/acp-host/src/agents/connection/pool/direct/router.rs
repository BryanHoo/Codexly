//! 每个线程只有一个有界收件箱。读管道只分派帧，慢视图、授权和磁盘写入都不会阻塞其他线程的 RPC。
use super::*;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub(super) struct Frame {
    pub message: Value,
    _permit: OwnedSemaphorePermit,
}

#[derive(Clone)]
pub(super) struct Router {
    routes: Arc<Mutex<HashMap<String, mpsc::Sender<Frame>>>>,
    pub(super) replies: mpsc::Sender<Value>,
    budget: Arc<Semaphore>,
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
        if routes.contains_key(id) {
            return Err(FAILED);
        }
        let (tx, events) = mpsc::channel(2048);
        routes.insert(id.to_owned(), tx);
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
            if let Some(sender) = routes.get(&id) {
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
                routes.remove(&id);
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
                if frame.message["method"] == "thread/closed" {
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
