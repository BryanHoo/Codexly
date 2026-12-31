use std::io;
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use uuid::Uuid;
#[cfg(unix)]
pub struct Listener {
    socket: UnixListener,
    _dir: tempfile::TempDir,
}
#[cfg(unix)]
impl Listener {
    pub fn bind(id: Uuid) -> io::Result<Self> {
        // macOS 限制套接字路径长度。私有目录固定在短路径下，不依赖两个进程各自的 TMPDIR。
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::Builder::new()
            .prefix(&format!("codexly-{id}"))
            .rand_bytes(0)
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")?;
        Ok(Self {
            socket: UnixListener::bind(dir.path().join("ipc"))?,
            _dir: dir,
        })
    }
    pub async fn accept(&mut self) -> io::Result<UnixStream> {
        self.socket.accept().await.map(|(s, _)| s)
    }
}
#[cfg(unix)]
pub async fn connect(id: Uuid) -> io::Result<UnixStream> {
    UnixStream::connect(format!("/tmp/codexly-{id}/ipc")).await
}
#[cfg(windows)]
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
#[cfg(windows)]
fn name(id: Uuid) -> String {
    format!(r"\\.\pipe\codexly-{id}")
}
#[cfg(windows)]
pub struct Listener(NamedPipeServer, String);
#[cfg(windows)]
impl Listener {
    pub fn bind(id: Uuid) -> io::Result<Self> {
        let name = name(id);
        Ok(Self(
            ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&name)?,
            name,
        ))
    }
    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        self.0.connect().await?;
        let next = ServerOptions::new()
            .reject_remote_clients(true)
            .create(&self.1)?;
        Ok(std::mem::replace(&mut self.0, next))
    }
}
#[cfg(windows)]
pub async fn connect(id: Uuid) -> io::Result<NamedPipeClient> {
    let path = name(id);
    loop {
        match ClientOptions::new().open(&path) {
            // 上一连接已被接受，下一管道实例尚未创建。外层握手统一限制总等待时间。
            Err(error) if error.raw_os_error() == Some(231) => {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            result => return result,
        }
    }
}
