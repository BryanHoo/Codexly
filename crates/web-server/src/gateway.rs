//! 启动器只持有公开端口和本机连接。浏览器离开后允许后台退出，下一条连接按需重新唤起。
use super::*;
use codexly_daemon_client::{self as ipc, Bootstrap, Endpoint, Stream};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Command,
    task::JoinSet,
    time::timeout,
};
use uuid::Uuid;
mod management;

#[derive(serde::Serialize, Deserialize)]
pub struct Forwarded<C> {
    #[serde(flatten)]
    pub config: C,
    #[serde(default)]
    pub resume: Option<access::Resume>,
    #[serde(default)]
    pub manage: bool,
}

pub type Handshake = ipc::Handshake<Forwarded<Config>>;

struct Registration {
    endpoint: Endpoint,
    id: Uuid,
    lease: Option<tokio::io::WriteHalf<Stream>>,
    resume: tokio::sync::watch::Receiver<Option<access::Resume>>,
}

struct Gateway {
    systemd_scope: bool,
    binary: PathBuf,
    bootstrap: Bootstrap,
    config: Config,
    control: Option<web_access::Control>,
    current: Mutex<Option<Arc<Registration>>>,
}

fn daemon_command(binary: &std::path::Path, systemd_scope: bool) -> Command {
    if !systemd_scope {
        return Command::new(binary);
    }
    // 独立进程组仍属于 Web 登录服务的 cgroup。只在该服务唤起后台时创建用户作用域，
    // 保留标准管道握手，让服务停止或重启只清理入口本身。路径中的 $ 必须按原文传递。
    let mut command = Command::new("/usr/bin/systemd-run");
    command.args(["--user", "--scope", "--quiet", "--collect"]);
    // 旧版 systemd 没有展开开关。固定参数无需展开，只在路径有歧义时才要求显式关闭。
    if binary.as_os_str().as_encoded_bytes().contains(&b'$') {
        command.arg("--expand-environment=no");
    }
    command.arg("--").arg(binary);
    command
}

impl Gateway {
    async fn register(
        &self,
        probe: bool,
        previous: Option<&Registration>,
    ) -> io::Result<Arc<Registration>> {
        let (endpoint, mut stream) = ipc::ensure(
            daemon_command(&self.binary, self.systemd_scope),
            &self.bootstrap,
        )
        .await?;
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
                manage: self.control.is_some(),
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
        // 仅本机入口接受经后台校验的设置请求。复用私有注册连接，不再额外开放控制端口。
        let lease = if let Some(control) = self.control.clone() {
            tokio::spawn(async move {
                tokio::select! {
                    _ = tx.closed() => {},
                    _ = web_access::receive(read, lease, control) => {}
                }
            });
            None
        } else {
            tokio::spawn(async move {
                tokio::select! {
                    _ = tx.closed() => {},
                    result = ipc::read(&mut read) => { tx.send_replace(result.ok()); }
                }
            });
            Some(lease)
        };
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
            if let Some(live) = &*slot
                && current
                    .as_ref()
                    .is_none_or(|previous| !Arc::ptr_eq(previous, live))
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
        // Windows 命名管道的 shutdown 只刷新写缓冲，不会向后台发送 EOF。
        // 浏览器断开时必须释放整条管道，否则后台会一直把它计为活跃连接。
        #[cfg(windows)]
        {
            let (mut request, mut response) = tcp.split();
            let (mut read, mut write) = tokio::io::split(&mut local);
            tokio::select! {
                result = tokio::io::copy(&mut request, &mut write) => result?,
                result = tokio::io::copy(&mut read, &mut response) => result?,
            };
        }
        #[cfg(not(windows))]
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

// 每个监听入口有自己的授权、注册和连接集。撤销 LAN 时只回收它的连接，
// 包括已升级的 WebSocket，不改变本机正在使用的地址和会话。
struct Listener {
    socket: BoundPort,
    gateway: Arc<Gateway>,
    clients: JoinSet<io::Result<()>>,
}

struct BoundPort {
    port: u16,
    primary: TcpListener,
    #[cfg(any(windows, target_os = "macos"))]
    loopback: Option<TcpListener>,
}

impl BoundPort {
    async fn listen(host: std::net::Ipv4Addr, port: u16) -> io::Result<Self> {
        let primary = TcpListener::bind((host, port)).await?;
        let port = primary.local_addr()?.port();
        // Windows 默认允许通配地址和回环地址共用端口，macOS 开启 SO_REUSEADDR 后也允许。
        // LAN 必须同时持有两个监听，避免后启动的本机服务接走配对请求。
        #[cfg(any(windows, target_os = "macos"))]
        let loopback = if host.is_loopback() {
            // 兼容只绑定通配地址的旧服务。仅探测端口占用，本机入口绝不监听外部地址。
            let probe = tokio::net::TcpSocket::new_v4()?;
            #[cfg(target_os = "macos")]
            probe.set_reuseaddr(true)?;
            probe.bind((std::net::Ipv4Addr::UNSPECIFIED, port).into())?;
            None
        } else {
            Some(TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?)
        };
        Ok(Self {
            port,
            primary,
            #[cfg(any(windows, target_os = "macos"))]
            loopback,
        })
    }

    async fn accept(&self) -> io::Result<(TcpStream, SocketAddr)> {
        #[cfg(any(windows, target_os = "macos"))]
        if let Some(loopback) = &self.loopback {
            return tokio::select! {
                result = self.primary.accept() => result,
                result = loopback.accept() => result,
            };
        }
        self.primary.accept().await
    }
}

async fn bind(host: std::net::Ipv4Addr, mut port: u16, fallback: bool) -> io::Result<BoundPort> {
    loop {
        match BoundPort::listen(host, port).await {
            Err(e) if fallback && port != 0 && e.kind() == io::ErrorKind::AddrInUse => {
                port = port.checked_add(1).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::AddrInUse, "AddrInUse: 端口 65535 已被占用")
                })?;
            }
            result => return result,
        }
    }
}

impl Listener {
    async fn new(
        socket: BoundPort,
        mut config: Config,
        cli: Option<&cli::Cli>,
        probe: bool,
        control: Option<web_access::Control>,
    ) -> io::Result<Self> {
        config.port = socket.port;
        let bootstrap = Bootstrap {
            application_directory: config.application_directory.clone(),
            legacy_directories: config.legacy_directories.clone(),
            acp_host: config.acp_host.clone(),
            acp_host_script: config.acp_host_script.clone(),
            managed_path: config.managed_path.clone(),
            migrate_instructions: cli.is_some()
                || (config.desktop_web && !config.legacy_directories.is_empty()),
            idle_timeout_ms: config.idle_timeout_ms,
        };
        let gateway = Arc::new(Gateway {
            systemd_scope: cfg!(target_os = "linux") && cli.is_some_and(|c| c.managed.is_some()),
            binary: std::env::current_exe()?,
            bootstrap,
            config,
            control,
            current: Mutex::default(),
        });
        let registration = gateway.register(probe, None).await.inspect_err(|e| {
            if let Some(cli) = cli {
                cli.storage_failed(&gateway.config.application_directory, e);
            }
        })?;
        *gateway.current.lock().await = Some(registration);
        Ok(Self {
            socket,
            gateway,
            clients: JoinSet::new(),
        })
    }

    async fn run(&mut self) -> io::Result<()> {
        loop {
            tokio::select! {
                Some(_) = self.clients.join_next() => {}
                accepted = self.socket.accept(), if self.clients.len() < 1024 => {
                    let (tcp, peer) = accepted?;
                    let gateway = self.gateway.clone();
                    self.clients.spawn(async move { gateway.forward(tcp, peer).await });
                }
            }
        }
    }

    async fn reconfigure(&mut self, access: access::Access, allow: bool, rotate: bool) {
        // 每个转发任务持有唯一的额外引用。等任务全部退出后，旧的 HTTP 长连接和
        // WebSocket 均不能再使用旧策略。保留原监听，切换期间没有重新抢占端口的窗口。
        self.clients.shutdown().await;
        let gateway = Arc::get_mut(&mut self.gateway).expect("all forwarding tasks stopped");
        gateway.config.access = Some(access);
        gateway.config.allow_external_files = allow;
        let old = gateway.current.get_mut().take();
        if !rotate && let Some(mut previous) = old.and_then(Arc::into_inner) {
            if let Some(mut lease) = previous.lease.take() {
                let _ = lease.write_u8(2).await;
            }
            // 后台已休眠时直接复用交还的快照。注册若失败，下一次连接仅按新策略重新注册。
            let next = gateway.register(false, Some(&previous)).await.ok();
            *gateway.current.get_mut() = next;
        }
    }

    async fn stop(&mut self, teardown: bool) {
        self.clients.shutdown().await;
        if teardown
            && let Some(mut registration) = self
                .gateway
                .current
                .lock()
                .await
                .take()
                .and_then(Arc::into_inner)
            && let Some(lease) = &mut registration.lease
            && lease.write_u8(1).await.is_ok()
        {
            let _ = timeout(Duration::from_secs(9), registration.resume.changed()).await;
        }
    }
}

// 桌面只通过继承的管道交接启动信息，监听地址、认证和权限都由入口设置决定。
// 必须定位到随包的独立 Web 构建，不能把 WebView、应用数据或进程工作目录当成站点。
pub async fn desktop() -> entry::Result<()> {
    let ipc::DesktopWeb {
        runtime,
        static_root,
    } = ipc::read(&mut tokio::io::stdin()).await?;
    if !runtime.application_directory.is_absolute()
        || !static_root.is_absolute()
        || !tokio::fs::symlink_metadata(&static_root).await?.is_dir()
        || !tokio::fs::symlink_metadata(static_root.join("index.html"))
            .await?
            .is_file()
    {
        return Err("浏览器资源不可用".into());
    }
    let static_root = tokio::fs::canonicalize(static_root).await?;
    let data = tokio::fs::canonicalize(&runtime.application_directory).await?;
    if data.starts_with(&static_root) || static_root.starts_with(&data) {
        return Err("浏览器资源不能与用户数据共用目录".into());
    }
    // 同一用户重复打开桌面程序时，禁止另一个入口继续使用已被前一个入口撤销的授权。
    let owner = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(data.join(".desktop-web.lock"))?;
    owner.try_lock()?;
    let mut config = daemon::internal_config(&runtime);
    config.desktop_web = true;
    config.port = start_options::DEFAULT_PORT;
    config.static_root = static_root;
    config.managed_path = runtime.managed_path;
    config.legacy_directories = runtime.legacy_directories;
    config.idle_timeout_ms = runtime.idle_timeout_ms;
    serve(config, &mut None).await
}

pub async fn serve(config: Config, cli: &mut Option<cli::Cli>) -> entry::Result<()> {
    if !config.host.is_loopback() && config.access.is_none() {
        return Err("LAN requires authentication".into());
    }
    let standalone = cli.is_some() || config.desktop_web;
    let socket = match bind(config.host, config.port, standalone).await {
        Err(e) if !standalone && e.kind() == io::ErrorKind::AddrInUse => {
            println!("EADDRINUSE");
            return Ok(());
        }
        result => result?,
    };
    let port = socket.port;
    // --lan 和托管登录项保留指定端口作为配对入口。另建本机地址，严禁把代理域名
    // 带到免配对入口。嵌入协议仍严格使用调用方请求的单个监听与授权。
    let (local_socket, local_config, network) = if cli.is_some() && config.access.is_some() {
        let host = std::net::Ipv4Addr::LOCALHOST;
        let local = bind(host, port.checked_add(1).unwrap_or(0), true).await?;
        let local_config = Config {
            host,
            access: None,
            allowed_hosts: vec![],
            allow_external_files: false,
            ..config.clone()
        };
        (local, local_config, Some(socket))
    } else {
        (socket, config.clone(), None)
    };
    let local_port = local_socket.port;
    let (control, requests) = web_access::channel();
    let manage = standalone && !local_config.remote_files();
    let mut local = Listener::new(
        local_socket,
        local_config,
        cli.as_ref(),
        cli.is_some(),
        manage.then(|| control.clone()),
    )
    .await?;
    let mut lan = management::Network::new(&config, cli.as_ref(), local_port, network).await?;
    let stop = cli.as_ref().map(|cli| cli.stop.clone()).unwrap_or_default();
    let (teardown, closing) = tokio::sync::oneshot::channel();
    let signal = if let Some(cli) = cli {
        let signal = cli::signal()?;
        cli.ready(&config, port, local_port, lan.lan()).await?;
        Some(signal)
    } else if config.desktop_web {
        None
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
    let reason = tokio::select! {
        _ = stop.cancelled() => None,
        // 主进程退出或崩溃时标准输入关闭，只释放本入口拥有的监听与连接。
        _ = web_access::receive(tokio::io::stdin(),tokio::io::stdout(),control), if config.desktop_web => None,
        reason = &mut signal => Some(reason),
        result = local.run() => return Ok(result?),
        result = lan.run(cli,requests) => return Ok(result?),
    };
    if let Some(cli) = cli {
        cli.stopping(reason);
    }
    lan.stop().await;
    local.stop(!standalone && closing.await.is_ok()).await;
    Ok(())
}

#[tokio::test]
async fn local_and_paired_listeners_reject_an_existing_port_in_either_order() {
    use std::net::Ipv4Addr;
    let (local, lan) = (Ipv4Addr::LOCALHOST, Ipv4Addr::UNSPECIFIED);
    for (first, next) in [(local, lan), (lan, local)] {
        let existing = TcpListener::bind((first, 0)).await.unwrap();
        let port = existing.local_addr().unwrap().port();
        assert!(
            matches!(bind(next, port, false).await, Err(e) if e.kind() == io::ErrorKind::AddrInUse)
        );
    }
}

#[tokio::test]
async fn paired_port_cannot_be_taken_over_by_a_later_loopback_server() {
    let lan = bind(std::net::Ipv4Addr::UNSPECIFIED, 0, false)
        .await
        .unwrap();
    let port = lan.port;
    let later = TcpListener::bind(("127.0.0.1", port)).await;
    assert_eq!(later.unwrap_err().kind(), io::ErrorKind::AddrInUse);
}

#[test]
fn login_service_starts_an_independent_scope_without_expanding_the_executable_path() {
    let path = std::path::Path::new("/home/$user/My Codexly/server");
    let direct = daemon_command(path, false);
    assert_eq!(direct.as_std().get_program(), path);
    let managed = daemon_command(path, true);
    let cmd = managed.as_std();
    assert_eq!(cmd.get_program(), "/usr/bin/systemd-run");
    let args: Vec<_> = cmd.get_args().collect();
    assert!(args.iter().any(|arg| *arg == "--user"));
    assert!(args.iter().any(|arg| *arg == "--scope"));
    assert!(args.iter().any(|arg| *arg == "--expand-environment=no"));
    assert_eq!(args.last().copied(), Some(path.as_os_str()));
    let plain = daemon_command(std::path::Path::new("/opt/codexly"), true);
    assert!(
        !plain
            .as_std()
            .get_args()
            .any(|arg| arg == "--expand-environment=no")
    );
}
