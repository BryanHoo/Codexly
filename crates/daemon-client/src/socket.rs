use std::io;
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use uuid::Uuid;
#[cfg(windows)]
use {
    std::os::windows::io::AsHandle,
    tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
    },
    windows_process_platform::daemon::{self, Peer},
};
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
#[cfg(unix)]
pub(super) fn verify_peer(stream: &UnixStream) -> io::Result<()> {
    if stream.peer_cred()?.uid() != nix::unistd::geteuid().as_raw() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Codexly 连接两端必须使用同一系统账户",
        ));
    }
    Ok(())
}
#[cfg(unix)]
pub(super) use verify_peer as verify_server;
#[cfg(unix)]
pub(super) use verify_peer as verify_client;

#[cfg(windows)]
pub(super) fn verify_server(stream: &NamedPipeClient) -> io::Result<()> {
    check_server(daemon::server(stream.as_handle())?)
}

#[cfg(windows)]
fn check_server(peer: Peer) -> io::Result<()> {
    let message = match peer {
        Peer::OtherAccount => {
            "Codexly 后台属于其他系统账户。请使用自己的数据目录，或切换到后台所属账户。"
        }
        Peer::SameAccount {
            local_elevated: false,
            peer_elevated: true,
        } => {
            "Codexly 后台正以管理员权限运行。请手动以管理员身份重新启动桌面端，或在管理员终端中启动 Web。"
        }
        Peer::SameAccount {
            local_elevated: true,
            peer_elevated: false,
        } => {
            "Codexly 后台正以普通权限运行。请以普通权限重新启动当前应用。若需管理员权限，请先等待任务结束，退出 Web 和桌面端，待后台关闭后再以管理员身份启动。"
        }
        Peer::SameAccount { .. } => return Ok(()),
    };
    Err(io::Error::new(io::ErrorKind::PermissionDenied, message))
}

#[cfg(windows)]
pub(super) fn verify_client(stream: &NamedPipeServer) -> io::Result<()> {
    match daemon::client(stream.as_handle())? {
        Peer::SameAccount {
            local_elevated,
            peer_elevated,
        } if local_elevated == peer_elevated => Ok(()),
        _ => Err(io::ErrorKind::PermissionDenied.into()),
    }
}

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

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn same_account_can_share_a_standard_or_an_elevated_daemon() {
        for elevated in [false, true] {
            check_server(Peer::SameAccount {
                local_elevated: elevated,
                peer_elevated: elevated,
            })
            .unwrap();
        }
    }

    #[test]
    fn mixed_elevation_requires_the_user_to_choose_how_to_restart() {
        for (local_elevated, expected) in
            [(false, "手动以管理员身份"), (true, "以普通权限重新启动")]
        {
            let err = check_server(Peer::SameAccount {
                local_elevated,
                peer_elevated: !local_elevated,
            })
            .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
            assert!(err.to_string().contains(expected));
        }
    }

    #[test]
    fn a_different_account_never_prompts_for_elevation() {
        let err = check_server(Peer::OtherAccount).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(!err.to_string().contains("管理员"));
    }
}
