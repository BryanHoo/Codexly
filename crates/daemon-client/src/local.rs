//! 桌面使用与公开入口相同的 HTTP 和 WebSocket 协议。私有套接字不监听 TCP，
//! 调用方只能提供 API 路径和业务请求头，无法指定远程主机、代理、Cookie 或升级协议。
use super::*;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Request, Response,
    body::Bytes,
    client::conn::http1,
    http::{self, Method, Uri, header},
};
use hyper_util::rt::TokioIo;
use tokio::sync::Mutex;
use tokio_tungstenite::{
    WebSocketStream, client_async,
    tungstenite::{Message, client::IntoClientRequest},
};

pub struct Client {
    binary: PathBuf,
    bootstrap: Bootstrap,
    endpoint: Mutex<Option<Endpoint>>,
}

pub struct Events(WebSocketStream<Stream>);

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Frame {
    Text(String),
    Close(u16),
}

impl Events {
    pub async fn send(&mut self, data: String) -> io::Result<()> {
        self.0
            .send(Message::Text(data.into()))
            .await
            .map_err(io::Error::other)
    }

    pub async fn receive(&mut self) -> io::Result<Frame> {
        while let Some(message) = self.0.next().await {
            match message.map_err(io::Error::other)? {
                Message::Text(s) => return Ok(Frame::Text(s.to_string())),
                Message::Close(close) => {
                    return Ok(Frame::Close(close.map_or(1005, |c| c.code.into())));
                }
                Message::Binary(_) => return Ok(Frame::Close(1002)),
                // tungstenite 在下一次读时自动发回 Pong。
                _ => continue,
            }
        }
        Ok(Frame::Close(1006))
    }
}

fn check_path(uri: &Uri) -> io::Result<()> {
    if uri.scheme().is_some()
        || uri.authority().is_some()
        || !uri.path().starts_with("/v1/")
        || uri.path() == "/v1/app-update"
        || uri.path().split('/').any(|part| matches!(part, "." | ".."))
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

async fn attach(mut stream: Stream) -> io::Result<Stream> {
    write(&mut stream, &Handshake::<()>::Local).await?;
    if timeout(HANDSHAKE, stream.read_u8()).await?? != 1 {
        return Err(io::ErrorKind::ConnectionAborted.into());
    }
    Ok(stream)
}

impl Client {
    pub fn new(binary: PathBuf, bootstrap: Bootstrap) -> Self {
        Self {
            binary,
            bootstrap,
            endpoint: Mutex::default(),
        }
    }

    async fn open(&self) -> io::Result<Stream> {
        let cached = *self.endpoint.lock().await;
        if let Some(endpoint) = cached
            && let Ok(stream) = endpoint.connect().await
            && let Ok(stream) = attach(stream).await
        {
            return Ok(stream);
        }
        // 只重试端点发现和握手。写入开始后的断开必须交由同一 SDK 用原幂等键恢复。
        let mut slot = self.endpoint.lock().await;
        if let Some(endpoint) = *slot
            && cached.is_none_or(|old| old.id != endpoint.id)
        {
            return attach(endpoint.connect().await?).await;
        }
        let (endpoint, stream) = ensure(Command::new(&self.binary), &self.bootstrap).await?;
        let stream = attach(stream).await?;
        *slot = Some(endpoint);
        Ok(stream)
    }

    pub async fn request(&self, input: Request<Vec<u8>>) -> io::Result<Response<Bytes>> {
        self.exchange(input, async |response| {
            let (head, body) = response.into_parts();
            let data = Limited::new(body, 128 * 1024 * 1024)
                .collect()
                .await
                .map_err(io::Error::other)?;
            Ok(Response::from_parts(head, data.to_bytes()))
        })
        .await
    }

    // 导出可能远大于单次 IPC 读取上限，直接流入保存窗口选择的临时文件。
    pub async fn download(&self, path: &str, output: &mut tokio::fs::File) -> io::Result<()> {
        use tokio::io::AsyncWriteExt;
        let request = Request::get(path).body(vec![]).map_err(io::Error::other)?;
        self.exchange(request, async |response| {
            if response.status() != http::StatusCode::OK {
                return Err(io::Error::other("Download failed"));
            }
            let mut body = response.into_body();
            while let Some(frame) = body.frame().await {
                if let Ok(bytes) = frame.map_err(io::Error::other)?.into_data() {
                    output.write_all(&bytes).await?;
                }
            }
            output.flush().await
        })
        .await
    }
    async fn exchange<T>(
        &self,
        input: Request<Vec<u8>>,
        handle: impl AsyncFnOnce(Response<hyper::body::Incoming>) -> io::Result<T>,
    ) -> io::Result<T> {
        let (parts, body) = input.into_parts();
        check_path(&parts.uri)?;
        if !matches!(
            parts.method,
            Method::GET | Method::POST | Method::PUT | Method::PATCH | Method::DELETE
        ) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut builder = Request::builder()
            .method(parts.method)
            .uri(parts.uri)
            .header(header::HOST, "localhost")
            .header(header::ORIGIN, "http://localhost");
        for key in [
            "content-type",
            "idempotency-key",
            "range",
            "if-none-match",
            "accept",
        ] {
            if let Some(value) = parts.headers.get(key) {
                builder = builder.header(key, value);
            }
        }
        let request = builder
            .body(Full::new(Bytes::from(body)))
            .map_err(io::Error::other)?;
        let (mut tx, connection) = http1::handshake(TokioIo::new(self.open().await?))
            .await
            .map_err(io::Error::other)?;
        let exchange = async {
            let response = tx.send_request(request).await.map_err(io::Error::other)?;
            handle(response).await
        };
        // 不留下脱离调用生命周期的连接任务。界面取消读取后立即关闭套接字，
        // 已被后台接收的普通写入则由后台独立完成并记录回执。
        tokio::pin!(exchange);
        tokio::select! {
            result = &mut exchange => result,
            done = connection => {
                done.map_err(io::Error::other)?;
                exchange.await
            }
        }
    }

    pub async fn subscribe(&self, path: &str) -> io::Result<Events> {
        let uri = path.parse::<Uri>().map_err(io::Error::other)?;
        check_path(&uri)?;
        if !uri.path().ends_with("/events") {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut request = format!("ws://localhost{uri}")
            .into_client_request()
            .map_err(io::Error::other)?;
        request.headers_mut().insert(
            header::ORIGIN,
            http::HeaderValue::from_static("http://localhost"),
        );
        let stream = self.open().await?;
        let (socket, _) = timeout(HANDSHAKE, client_async(request, stream))
            .await?
            .map_err(io::Error::other)?;
        Ok(Events(socket))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_api_or_non_local_targets() {
        for target in [
            "/",
            "/v1/../config",
            "/v1/app-update",
            "http://invalid.test/v1/projects",
            "//localhost/v1/projects",
        ] {
            assert!(check_path(&target.parse().unwrap()).is_err());
        }
        assert!(check_path(&"/v1/projects/test/tasks?limit=2".parse().unwrap()).is_ok());
    }
}
