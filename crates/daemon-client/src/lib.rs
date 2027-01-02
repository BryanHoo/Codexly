//! Web 启动器和桌面原生桥共用的本机连接。此层不打开业务数据库，也不向 WebView 暴露凭据。
#[cfg(feature = "local")]
pub mod local;
pub mod socket;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    fs::{self, File, TryLockError},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    process::Command,
    time::timeout,
};
use uuid::Uuid;

#[cfg(unix)]
pub type Stream = tokio::net::UnixStream;
#[cfg(windows)]
pub type Stream = tokio::net::windows::named_pipe::NamedPipeClient;
#[cfg(unix)]
pub type Incoming = tokio::net::UnixStream;
#[cfg(windows)]
pub type Incoming = tokio::net::windows::named_pipe::NamedPipeServer;

const DESCRIPTOR: &str = ".daemon-endpoint";
const PROTOCOL: &[u8] = b"codexly/daemon/v1/state-v2";
const HANDSHAKE: Duration = Duration::from_secs(4);
const MAX_CONTROL_BYTES: usize = 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWeb {
    pub runtime: Bootstrap,
    pub static_root: PathBuf,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub application_directory: PathBuf,
    pub legacy_directories: Vec<PathBuf>,
    pub acp_host: PathBuf,
    pub acp_host_script: Option<PathBuf>,
    pub managed_path: Option<String>,
    pub migrate_instructions: bool,
    pub idle_timeout_ms: Option<u64>,
}

/// 本地调用与端口转发只在凭据握手后分流。HTTP 请求无权指定入口或修改会话策略。
#[derive(Serialize, Deserialize)]
pub enum Handshake<C> {
    Register {
        id: Uuid,
        config: Box<C>,
        executable: PathBuf,
        probe: bool,
    },
    Http {
        id: Uuid,
        peer: std::net::SocketAddr,
    },
    Local,
}

#[derive(Clone, Copy)]
pub struct Endpoint {
    id: Uuid,
    server: Uuid,
    client: Uuid,
}

fn private_lock(root: &Path, name: &str) -> io::Result<File> {
    let path = root.join(name);
    if path.is_symlink() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut options = File::options();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// 选主锁一直持有到宿主回收完成，端点文件仅用于发现，绝不能用 PID 或时间抢锁。
#[derive(Debug)]
pub struct Ownership([File; 2]);

impl Drop for Ownership {
    fn drop(&mut self) {
        // 并行启动的子进程可能短暂继承文件描述符，先显式释放旧宿主锁，最后交还后台锁。
        for file in &self.0 {
            let _ = file.unlock();
        }
    }
}

pub fn claim(root: &Path) -> io::Result<Ownership> {
    let owner = private_lock(root, ".daemon.lock")?;
    owner.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => io::Error::from(io::ErrorKind::AlreadyExists),
        TryLockError::Error(error) => error,
    })?;
    // 旧桌面和 Web 各自选举 ACP 宿主。升级时继续占用同一锁，且必须先于目录迁移。
    // 已有旧宿主时不能连接它或恢复 active 任务，否则可能重复投递。
    let legacy = private_lock(root, ".acp-owner-rust-v1-db2")?;
    legacy.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => io::Error::new(
            io::ErrorKind::ResourceBusy,
            "请先退出仍在运行的旧版 Codexly，避免同时投递历史计划",
        ),
        TryLockError::Error(error) => error,
    })?;
    Ok(Ownership([legacy, owner]))
}

pub struct Listener {
    pub socket: socket::Listener,
    pub endpoint: Endpoint,
    path: PathBuf,
}

impl Listener {
    pub fn publish(root: &Path) -> io::Result<Self> {
        let endpoint = Endpoint {
            id: Uuid::new_v4(),
            server: Uuid::new_v4(),
            client: Uuid::new_v4(),
        };
        let socket = socket::Listener::bind(endpoint.id)?;
        let path = root.join(DESCRIPTOR);
        let mut file = tempfile::NamedTempFile::new_in(root)?;
        for key in [endpoint.id, endpoint.server, endpoint.client] {
            file.write_all(key.as_bytes())?;
        }
        file.persist(&path).map_err(|e| e.error)?;
        Ok(Self {
            socket,
            endpoint,
            path,
        })
    }
}
impl Drop for Listener {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn discover(root: &Path) -> io::Result<Endpoint> {
    let path = root.join(DESCRIPTOR);
    let metadata = path.symlink_metadata()?;
    if !metadata.is_file() || metadata.len() != 48 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    let mut file = File::open(path)?;
    let mut key = || -> io::Result<Uuid> {
        let mut bytes = [0; 16];
        file.read_exact(&mut bytes)?;
        Ok(Uuid::from_bytes(bytes))
    };
    Ok(Endpoint {
        id: key()?,
        server: key()?,
        client: key()?,
    })
}

async fn verify(stream: &mut (impl AsyncRead + Unpin), expected: &[u8]) -> io::Result<()> {
    let mut bytes = vec![0; expected.len()];
    stream.read_exact(&mut bytes).await?;
    if !bool::from(bytes.ct_eq(expected)) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

impl Endpoint {
    /// 先验证对方持有服务端凭据，再发送任何客户端凭据、目录、配对码或业务请求。
    pub async fn connect(&self) -> io::Result<Stream> {
        timeout(HANDSHAKE, async {
            let mut stream = socket::connect(self.id).await?;
            verify(&mut stream, self.server.as_bytes()).await?;
            verify(&mut stream, PROTOCOL).await?;
            stream.write_all(self.client.as_bytes()).await?;
            Ok(stream)
        })
        .await?
    }
    pub async fn accept<T: DeserializeOwned>(&self, stream: &mut Incoming) -> io::Result<T> {
        timeout(HANDSHAKE, async {
            stream.write_all(self.server.as_bytes()).await?;
            stream.write_all(PROTOCOL).await?;
            verify(stream, self.client.as_bytes()).await?;
            read(stream).await
        })
        .await?
    }
}

pub async fn read<T: DeserializeOwned>(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<T> {
    let size = stream.read_u32().await? as usize;
    if size == 0 || size > MAX_CONTROL_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = vec![0; size];
    stream.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub async fn write(
    stream: &mut (impl AsyncWrite + Unpin),
    message: &impl Serialize,
) -> io::Result<()> {
    let bytes = serde_json::to_vec(message)?;
    if bytes.len() > MAX_CONTROL_BYTES {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(&bytes).await
}

/// 只在首次连接或已确认断开时进入启动临界区。启动锁覆盖探测、拉起和就绪握手，
/// 正常请求持有同一代端点，不查磁盘。握手失败时禁止向陌生进程重放写操作。
pub async fn ensure(mut command: Command, bootstrap: &Bootstrap) -> io::Result<(Endpoint, Stream)> {
    let root = bootstrap.application_directory.clone();
    if !root.is_absolute() || !Path::new(command.as_std().get_program()).is_absolute() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    command.arg("--daemon");
    timeout(Duration::from_secs(45), async {
        let startup = tokio::task::spawn_blocking(move || {
            fs::create_dir_all(&root)?;
            private_lock(&root, ".daemon-start.lock")
        })
        .await??;
        // 不把可能无限等待的阻塞文件锁留给运行时，启动超时或取消时必须能释放线程。
        loop {
            match startup.try_lock() {
                Ok(()) => break,
                Err(TryLockError::WouldBlock) => {
                    tokio::time::sleep(Duration::from_millis(25)).await
                }
                Err(TryLockError::Error(error)) => return Err(error),
            }
        }
        let root = &bootstrap.application_directory;
        loop {
            // 退出期间旧进程仍在回收宿主，等它完整释放所有权再启动新一代。
            match claim(root) {
                Ok(owner) => {
                    drop(owner);
                    spawn(&mut command, bootstrap).await?;
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let result = match discover(root) {
                Ok(endpoint) => endpoint.connect().await.map(|stream| (endpoint, stream)),
                Err(e) => Err(e),
            };
            match result {
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound
                            | io::ErrorKind::ConnectionRefused
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::UnexpectedEof
                    ) =>
                {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                }
                result => {
                    drop(startup);
                    return result;
                }
            }
        }
    })
    .await?
}

async fn spawn(command: &mut Command, bootstrap: &Bootstrap) -> io::Result<()> {
    // 与终端信号组、启动器的 stdin 和诊断管道分离。保留一个只用于就绪应答的短管道。
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0800_0200);
    let mut child = command
        .env_remove("CODEXLY_LAN_PASSWORD")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut input = child.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
    let mut output = child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    let mut payload = serde_json::to_vec(bootstrap)?;
    payload.push(b'\n');
    input.write_all(&payload).await?;
    drop(input);
    let result: Result<(), String> = read(&mut output).await?;
    result.map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ownership_excludes_previous_acp_host_before_opening_the_catalog() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let legacy = private_lock(root, ".acp-owner-rust-v1-db2").unwrap();
        legacy.try_lock().unwrap();
        // 新版要在任何迁移或中断恢复前拒绝旧宿主，不能先改动它仍在使用的任务。
        assert_eq!(claim(root).unwrap_err().kind(), io::ErrorKind::ResourceBusy);
        legacy.unlock().unwrap();
        let owner = claim(root).unwrap();
        assert!(matches!(legacy.try_lock(), Err(TryLockError::WouldBlock)));
        drop(owner);
        legacy.try_lock().unwrap();
    }

    #[tokio::test]
    async fn exclusive_owner_replaces_stale_endpoint_and_rejects_wrong_credentials() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let owner = claim(root).unwrap();
        assert_eq!(
            claim(root).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        fs::write(root.join(DESCRIPTOR), b"stale").unwrap();
        let mut listener = Listener::publish(root).unwrap();
        let mut address = discover(root).unwrap();
        address.client = Uuid::new_v4();
        let connect = async { address.connect().await.unwrap() };
        let accept = async {
            let mut stream = listener.socket.accept().await.unwrap();
            listener.endpoint.accept::<u8>(&mut stream).await
        };
        let (_, rejected) = tokio::join!(connect, accept);
        assert_eq!(
            rejected.unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        drop(listener);
        drop(owner);
        assert!(!root.join(DESCRIPTOR).exists());
        assert!(claim(root).is_ok());
    }

    #[tokio::test]
    async fn reject_oversized_control_frame_before_allocating_a_payload() {
        let header = u32::MAX.to_be_bytes();
        assert_eq!(
            read::<u8>(&mut header.as_slice()).await.unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
