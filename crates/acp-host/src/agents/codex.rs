//! Codex App Server 的双向 JSONL 连接。宿主请求与服务端请求各有独立的编号空间。
pub(super) mod approval;
pub(super) mod items;
pub(super) mod questions;
use super::*;
use codexly_service::acp_transport::{MAX_REQUESTS, read_frame};
use std::sync::{
    Arc, Mutex as StdMutex,
    atomic::{AtomicU64, Ordering},
};
use tokio::{
    io::{AsyncRead, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin},
    sync::oneshot,
    time::{Duration, timeout},
};

type Pending = Arc<StdMutex<HashMap<u64, oneshot::Sender<Value>>>>;

struct Registration<'a>(&'a Pending, u64);

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(&self.1);
        }
    }
}

pub(super) struct Client {
    pub(super) version: String,
    input: Mutex<ChildStdin>,
    pending: Pending,
    next: AtomicU64,
    pub(super) stopped: CancellationToken,
}

impl Drop for Client {
    fn drop(&mut self) {
        self.stopped.cancel();
    }
}

// 只在完整帧边界分派。任何回调均不能等待同一管道上的响应，慢会话由各自的有界队列隔离。
async fn read(
    output: impl AsyncRead + Unpin,
    limit: usize,
    pending: &Pending,
    mut dispatch: impl FnMut(Value, usize) -> Result<()>,
) -> Result<()> {
    let mut reader = BufReader::new(output);
    let mut line = Vec::new();
    loop {
        let frame = read_frame(&mut reader, &mut line, limit)
            .await
            .map_err(|_| FAILED)?;
        if frame["method"].is_string() {
            dispatch(frame, line.len())?;
            continue;
        }
        let id = frame["id"].as_u64().ok_or(FAILED)?;
        if frame.get("result").is_some() == frame.get("error").is_some() {
            return Err(FAILED);
        }
        // 已取消或超时的查询可能仍会收到迟到的响应，不能交给其他请求。
        if let Some(tx) = pending.lock().map_err(|_| FAILED)?.remove(&id) {
            let _ = tx.send(frame);
        }
    }
}

impl Client {
    pub(super) async fn connect(
        child: &mut Child,
        limit: usize,
        dispatch: impl FnMut(Value, usize) -> Result<()> + Send + 'static,
    ) -> Result<Self> {
        let output = child.stdout.take().ok_or(FAILED)?;
        let input = child.stdin.take().ok_or(FAILED)?;
        let pending = Pending::default();
        let stopped = CancellationToken::new();
        let mut client = Self {
            version: String::new(),
            input: Mutex::new(input),
            pending: pending.clone(),
            next: AtomicU64::new(1),
            stopped: stopped.clone(),
        };
        tokio::spawn(async move {
            tokio::select! {
                _ = stopped.cancelled() => (),
                _ = read(output, limit, &pending, dispatch) => stopped.cancel(),
            }
        });
        let init = client.call("initialize", json!({
            "clientInfo":{"name":"codexly","title":"Codexly","version":env!("CARGO_PKG_VERSION")},
            // 附加工作目录和会话权限更新在配套 CLI 中需要实验能力。
            "capabilities":{"experimentalApi":true}
        })).await?;
        // 两种协议都有 initialize。ACP 的响应也能解析成对象，必须确认原生握手的必填字段。
        let agent = init["result"]["userAgent"]
            .as_str()
            .and_then(|v| v.split_whitespace().next())
            .ok_or(FAILED)?;
        client.version = agent
            .split_once('/')
            .map(|(_, v)| v)
            .filter(|v| {
                !v.is_empty()
                    && v.len() <= 64
                    && v.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
            })
            .unwrap_or("unknown")
            .to_owned();
        client.write(json!({"method":"initialized"})).await?;
        Ok(client)
    }

    pub(super) async fn write(&self, frame: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| FAILED)?;
        bytes.push(b'\n');
        let mut input = self.input.lock().await;
        if self.stopped.is_cancelled() {
            return Err(FAILED);
        }
        // 部分写入超时或被取消后，下一条消息已无法确定行边界，必须终止整条连接。
        let guard = self.stopped.clone().drop_guard();
        timeout(Duration::from_secs(15), input.write_all(&bytes))
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?;
        guard.disarm();
        Ok(())
    }

    pub(super) async fn request(&self, method: &str, params: Value) -> Result<Value> {
        let mut frame = timeout(Duration::from_secs(30), self.call(method, params))
            .await
            .map_err(|_| FAILED)??;
        frame.get_mut("result").map(Value::take).ok_or(FAILED)
    }

    pub(super) async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().map_err(|_| FAILED)?;
            if pending.len() >= MAX_REQUESTS {
                return Err(FAILED);
            }
            pending.insert(id, tx);
        }
        let _registration = Registration(&self.pending, id);
        let mut frame = json!({"id":id,"method":method});
        if !params.is_null() {
            frame["params"] = params;
        }
        self.write(frame).await?;
        tokio::select! {
            biased;
            result = rx => result.map_err(|_| FAILED),
            _ = self.stopped.cancelled() => Err(FAILED),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bidirectional_frames_keep_request_ids_separate_and_reject_truncation() {
        let pending = Pending::default();
        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().insert(7, tx);
        let stream = b"{\"id\":7,\"method\":\"ask\"}\n{\"id\":1,\"result\":{}}\n{\"id\":7,\"result\":42}\n{}";
        let mut requests = vec![];
        assert!(
            read(&stream[..], 256, &pending, |v, _| {
                requests.push(v);
                Ok(())
            })
            .await
            .is_err()
        );
        assert_eq!(requests, [json!({"id":7,"method":"ask"})]);
        assert_eq!(rx.await.unwrap()["result"], 42);
        assert!(
            read(&stream[..], 10, &pending, |_, _| panic!())
                .await
                .is_err()
        );
    }
}
