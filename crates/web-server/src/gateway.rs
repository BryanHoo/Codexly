//! 启动器只持有公开端口和本机连接。浏览器离开后允许后台退出，下一条连接按需重新唤起。
use super::*;
use codexly_daemon_client::{self as ipc, Bootstrap, Endpoint, Stream};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    task::JoinSet,
    time::timeout,
};
use uuid::Uuid;

#[derive(serde::Serialize, Deserialize)]
pub struct Forwarded<C> {
    #[serde(flatten)]
    pub config: C,
    #[serde(default)]
    pub resume: Option<access::Resume>,
}

pub type Handshake = ipc::Handshake<Forwarded<Config>>;

struct Registration {
    endpoint: Endpoint,
    id: Uuid,
    lease: tokio::io::WriteHalf<Stream>,
    resume: tokio::sync::watch::Receiver<Option<access::Resume>>,
}

struct Gateway {
    binary: PathBuf,
    bootstrap: Bootstrap,
    config: Config,
    current: Mutex<Option<Arc<Registration>>>,
}

impl Gateway {
    async fn register(
        &self,
        probe: bool,
        previous: Option<&Registration>,
    ) -> io::Result<Arc<Registration>> {
        let (endpoint, mut stream) = ipc::ensure(&self.binary, &self.bootstrap).await?;
        let resume = if let Some(previous) = previous
            && self.config.access.is_some()
        {
            let mut rx = previous.resume.clone();
            let _ = timeout(Duration::from_millis(500), rx.changed()).await;
            rx.borrow().clone()
        } else {
            None
        };
        let id = Uuid::new_v4();
        let request = ipc::Handshake::Register {
            id,
            config: Box::new(Forwarded {
                config: &self.config,
                resume,
            }),
            executable: self.binary.clone(),
            probe,
        };
        ipc::write(&mut stream, &request).await?;
        let result: Result<(), String> =
            timeout(Duration::from_secs(10), ipc::read(&mut stream)).await??;
        result.map_err(io::Error::other)?;
        // 持续接收控制通道，避免较多配对会话时写满本机管道，阻塞后台退出。
        let (mut read, lease) = tokio::io::split(stream);
        let (tx, resume) = tokio::sync::watch::channel(None);
        tokio::spawn(async move {
            tokio::select! {
                _ = tx.closed() => {},
                result = ipc::read(&mut read) => { tx.send_replace(result.ok()); }
            }
        });
        Ok(Arc::new(Registration {
            endpoint,
            id,
            lease,
            resume,
        }))
    }

    async fn open(&self, peer: SocketAddr) -> io::Result<Stream> {
        let current = self.current.lock().await.clone();
        if let Some(ref registration) = current
            && let Ok(stream) = registration.open(peer).await
        {
            return Ok(stream);
        }
        // 只在交付首字节之前允许换代。已有写入的 TCP 连接出错直接结束，不能透明重发。
        let registration = {
            let mut slot = self.current.lock().await;
            if let (Some(previous), Some(live)) = (&current, &*slot)
                && !Arc::ptr_eq(previous, live)
            {
                live.clone()
            } else {
                let registered = self.register(false, current.as_deref()).await?;
                *slot = Some(registered.clone());
                registered
            }
        };
        registration.open(peer).await
    }

    async fn forward(&self, mut tcp: TcpStream, peer: SocketAddr) -> io::Result<()> {
        tcp.set_nodelay(true)?;
        // 不为预连接或端口探测拉起后台。
        if timeout(Duration::from_secs(30), tcp.peek(&mut [0])).await?? == 0 {
            return Ok(());
        }
        let mut local = self.open(peer).await?;
        tokio::io::copy_bidirectional(&mut tcp, &mut local).await?;
        Ok(())
    }
}

impl Registration {
    async fn open(&self, peer: SocketAddr) -> io::Result<Stream> {
        let mut local = self.endpoint.connect().await?;
        ipc::write(&mut local, &Handshake::Http { id: self.id, peer }).await?;
        if timeout(Duration::from_secs(4), local.read_u8()).await?? != 1 {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        Ok(local)
    }
}

pub async fn serve(config: Config, cli: &mut Option<cli::Cli>) -> entry::Result<()> {
    if !config.host.is_loopback() && config.access.is_none() {
        return Err("LAN requires authentication".into());
    }
    let mut port = config.port;
    let listener = loop {
        match TcpListener::bind((config.host, port)).await {
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                if cli.is_none() {
                    println!("EADDRINUSE");
                    return Ok(());
                }
                port = port
                    .checked_add(1)
                    .ok_or("AddrInUse: 端口 65535 已被占用")?;
            }
            result => break result?,
        }
    };
    let port = listener.local_addr()?.port();
    let bootstrap = Bootstrap {
        application_directory: config.application_directory.clone(),
        legacy_directories: config.legacy_directories.clone(),
        acp_host: config.acp_host.clone(),
        acp_host_script: config.acp_host_script.clone(),
        managed_path: config.managed_path.clone(),
        migrate_instructions: cli.is_some(),
        idle_timeout_ms: config.idle_timeout_ms,
    };
    let gateway = Arc::new(Gateway {
        binary: std::env::current_exe()?,
        bootstrap,
        config,
        current: Mutex::default(),
    });
    let registration = gateway
        .register(cli.is_some(), None)
        .await
        .inspect_err(|e| {
            if let Some(cli) = cli {
                cli.storage_failed(&gateway.config.application_directory, e);
            }
        })?;
    *gateway.current.lock().await = Some(registration);
    let stop = cli.as_ref().map(|cli| cli.stop.clone()).unwrap_or_default();
    let (teardown, closing) = tokio::sync::oneshot::channel();
    let signal = if let Some(cli) = cli {
        let signal = cli::signal()?;
        cli.ready(&gateway.config, port, stop.clone()).await?;
        Some(signal)
    } else {
        let closed = stop.clone();
        std::thread::spawn(move || {
            let mut action = String::new();
            if io::stdin().lock().read_line(&mut action).is_ok() && action.trim() == "teardown" {
                let _ = teardown.send(());
            }
            closed.cancel();
        });
        println!("{port}");
        None
    };
    let signal = async {
        if let Some(signal) = signal {
            signal.await
        } else {
            std::future::pending().await
        }
    };
    tokio::pin!(signal);
    let mut clients = JoinSet::new();
    let reason = loop {
        tokio::select! {
            _ = stop.cancelled() => break None,
            reason = &mut signal => break Some(reason),
            Some(_) = clients.join_next() => {}
            accepted = listener.accept(), if clients.len() < 1024 => {
                let (tcp, peer) = accepted?;
                let gateway = gateway.clone();
                clients.spawn(async move { gateway.forward(tcp, peer).await });
            }
        }
    };
    if let Some(cli) = cli {
        cli.stopping(reason);
    }
    clients.shutdown().await;
    if cli.is_none()
        && closing.await.is_ok()
        && let Some(mut registration) = gateway
            .current
            .lock()
            .await
            .take()
            .and_then(Arc::into_inner)
        && registration.lease.write_u8(1).await.is_ok()
    {
        let _ = timeout(Duration::from_secs(9), registration.resume.changed()).await;
    }
    Ok(())
}
