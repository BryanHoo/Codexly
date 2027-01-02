//! 单个数据目录只有一个业务运行时。Web 入口只隔离传输和授权，所有任务共享同一快照水位。
use super::*;
use crate::gateway::Handshake;
use codexly_daemon_client::{self as ipc, Bootstrap, Endpoint, Incoming};
use hyper::{server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, io::Write, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::watch,
    task::JoinSet,
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use uuid::Uuid;

// 同一把锁保护连接数和代次。即便查询数据库期间有新连接进来又离开，也必须重新计时。
type Active = watch::Sender<Option<(usize, u64)>>;
pub struct Activity {
    active: Active,
    update: Mutex<Option<Instant>>,
}
pub struct Lease(Active);

impl Default for Activity {
    fn default() -> Self {
        Self {
            active: watch::channel(Some((0, 0))).0,
            update: Mutex::default(),
        }
    }
}

impl Activity {
    pub fn enter(&self) -> Option<Lease> {
        self.active
            .send_if_modified(|count| {
                if let Some((n, generation)) = count {
                    *n += 1;
                    *generation = generation.wrapping_add(1);
                    true
                } else {
                    false
                }
            })
            .then(|| Lease(self.active.clone()))
    }

    // 最后的订阅断开后，终态和宿主目录写入仍可到达。只在无人时更新代次，
    // 让空闲计时从收尾开始，并使正在复核待处理工作的查询失效。
    pub fn progress(&self) {
        self.active.send_if_modified(|state| {
            let Some((0, generation)) = state else {
                return false;
            };
            *generation = generation.wrapping_add(1);
            true
        });
    }

    pub async fn prepare_update(&self) {
        *self.update.lock().await = Some(Instant::now());
    }

    async fn idle(&self, backend: &Backend, duration: Duration) {
        let mut changes = self.active.subscribe();
        loop {
            let Ok(snapshot) = changes
                .wait_for(|state| matches!(state, Some((0, _))))
                .await
                .map(|s| *s)
            else {
                return;
            };
            // 安装程序即将替换二进制。最后一个客户端断开后只跳过本次计时，
            // 仍需完整核对在途工作和代次。若其他客户端继续使用，安装意图很快失效。
            let upgrading = self
                .update
                .lock()
                .await
                .take()
                .is_some_and(|at| at.elapsed() < Duration::from_secs(30));
            if !upgrading && timeout(duration, changes.changed()).await.is_ok() {
                continue;
            }
            // 后台只在无人时复核轻量 SQL。读库失败、刚接入或查询期间发生过写入均放弃退出。
            if !matches!(backend.catalog.has_pending_work().await, Ok(false))
                || !backend.host.idle().await
            {
                continue;
            }
            if self.active.send_if_modified(|count| {
                if *count != snapshot {
                    return false;
                }
                *count = None;
                true
            }) {
                return;
            }
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.0.send_modify(|count| {
            if let Some((n, _)) = count {
                *n -= 1;
            }
        });
    }
}

type Gateways = Arc<Mutex<HashMap<Uuid, Router>>>;

impl Server {
    async fn attach(shared: Arc<Backend>, config: Config, executable: PathBuf) -> App {
        let temporary_cwd = tokio::fs::canonicalize(&config.standalone_cwd)
            .await
            .map(|root| PathBuf::from(codexly_service::local_catalog::project_path(&root)))
            .unwrap_or_else(|_| config.standalone_cwd.clone());
        Self::new(shared, config, executable, temporary_cwd)
    }

    // 已保存的计划使用创建时的真实目录。即使路径后来指向其他位置，也不得重新授予新目标权限。
    pub(super) fn plan_scope(&self, root: Option<PathBuf>) -> App {
        let mut config = internal_config(&self.bootstrap);
        if let Some(path) = root {
            config.standalone_cwd = path.clone();
            config.workspace_roots = vec![path];
        }
        let cwd = config.standalone_cwd.clone();
        Self::new(self.shared.clone(), config, PathBuf::new(), cwd)
    }

    fn new(
        shared: Arc<Backend>,
        config: Config,
        executable: PathBuf,
        temporary_cwd: PathBuf,
    ) -> App {
        let policy = Sha256::digest(
            json!([
                config.access.is_some(),
                config.allow_external_files,
                config.allowed_hosts,
                config.workspace_roots,
                temporary_cwd
            ])
            .to_string(),
        )
        .into();
        Arc::new(Self {
            shared,
            config,
            executable,
            temporary_cwd,
            policy,
            sessions: Mutex::default(),
            file_search: Default::default(),
        })
    }
}

async fn register(
    shared: Arc<Backend>,
    forwarded: gateway::Forwarded<Config>,
    executable: PathBuf,
    probe: bool,
) -> io::Result<App> {
    let gateway::Forwarded { config, resume, .. } = forwarded;
    if config.application_directory != shared.bootstrap.application_directory
        || (!config.host.is_loopback() && config.access.is_none())
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let state = Server::attach(shared, config, executable).await;
    if let (Some(access), Some(snapshot)) = (&state.config.access, resume) {
        state.sessions.lock().await.restore(access, snapshot);
    }
    if probe {
        let check = host::call(&state, "agents.progress", json!({}), Value::Null);
        if !matches!(timeout(Duration::from_secs(5), check).await, Ok(Ok(ref progress)) if progress["operations"].is_array())
        {
            return Err(io::Error::other(
                "Web 启动失败，ACP 宿主未正常响应。请检查系统兼容性和执行权限，并重新安装 Codexly。",
            ));
        }
    }
    Ok(state)
}

async fn connection(
    shared: Arc<Backend>,
    gateways: Gateways,
    local: Router,
    endpoint: Endpoint,
    mut stream: Incoming,
    stop: CancellationToken,
) -> io::Result<()> {
    let handshake = endpoint.accept(&mut stream).await?;
    let _lease = shared
        .activity
        .enter()
        .ok_or(io::ErrorKind::ConnectionAborted)?;
    let (app, peer) = match handshake {
        Handshake::Register {
            id,
            config,
            executable,
            probe,
        } => {
            let manage =
                config.manage && config.config.host.is_loopback() && !config.config.remote_files();
            let app = register(shared.clone(), *config, executable, probe).await;
            let result = app.as_ref().map(|_| ()).map_err(ToString::to_string);
            return if let Ok(app) = app {
                let (tx, mut rx) = web_access::channel();
                gateways
                    .lock()
                    .await
                    .insert(id, router(app.clone(), manage.then_some(tx)));
                // 启动器保留原端口以支持下次唤醒，空控制通道本身不算用户连接。
                drop(_lease);
                let wait = async {
                    ipc::write(&mut stream, &result).await?;
                    let signal = loop {
                        tokio::select! {
                            signal = stream.read_u8() => break signal?,
                            _ = stop.cancelled() => break 0,
                            Some(request) = rx.recv(), if manage => {
                                web_access::relay(&mut stream, request).await?;
                            },
                        }
                    };
                    // 仅切换文件策略或正常空闲退出可延续配对。改密、停用和异常掉线不交还快照。
                    if app.config.access.is_some()
                        && (signal == 2 || shared.activity.active.borrow().is_none())
                    {
                        let snapshot = app.sessions.lock().await.snapshot();
                        ipc::write(&mut stream, &snapshot).await?;
                    }
                    Ok::<_, io::Error>(signal)
                }
                .await;
                let mut active = gateways.lock().await;
                active.remove(&id);
                // 仅隔离测试的显式清场指令等待后台退出。EOF、崩溃和正式启动器退出只释放连接。
                if matches!(wait, Ok(1))
                    && active.is_empty()
                    && shared.bootstrap.idle_timeout_ms.is_some()
                {
                    let _ = shared.teardown.try_send(stream);
                }
                Ok(())
            } else {
                ipc::write(&mut stream, &result).await
            };
        }
        Handshake::Http { id, peer } => {
            let app = gateways
                .lock()
                .await
                .get(&id)
                .cloned()
                .ok_or(io::ErrorKind::NotConnected)?;
            (app, peer)
        }
        Handshake::Local => (local, SocketAddr::from(([127, 0, 0, 1], 0))),
    };
    stream.write_u8(1).await?;
    let service = service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
        req.extensions_mut().insert(ConnectInfo(peer));
        app.clone().oneshot(req)
    });
    let _ = http1::Builder::new()
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades()
        .await;
    Ok(())
}

fn ready(status: Result<(), String>) -> io::Result<()> {
    let frame = serde_json::to_vec(&status)?;
    let mut out = io::stdout().lock();
    out.write_all(&(frame.len() as u32).to_be_bytes())?;
    out.write_all(&frame)?;
    out.flush()
}

pub async fn run() -> entry::Result<()> {
    let mut announced = false;
    let result = serve(&mut announced).await;
    if !announced && let Err(error) = &result {
        let _ = ready(Err(error.to_string()));
    }
    result
}

pub(super) fn internal_config(bootstrap: &Bootstrap) -> Config {
    let root = &bootstrap.application_directory;
    Config {
        desktop_web: false,
        host: std::net::Ipv4Addr::LOCALHOST,
        port: 0,
        application_directory: root.clone(),
        legacy_directories: vec![],
        static_root: PathBuf::new(),
        standalone_cwd: root.parent().unwrap_or(root).to_owned(),
        node: PathBuf::new(),
        node_version: None,
        managed_path: None,
        acp_host: bootstrap.acp_host.clone(),
        acp_host_script: None,
        access: None,
        allow_external_files: false,
        allowed_hosts: vec![],
        workspace_roots: vec![],
        idle_timeout_ms: None,
    }
}

async fn serve(announced: &mut bool) -> entry::Result<()> {
    let mut line = String::new();
    std::io::Read::take(io::stdin().lock(), 1024 * 1024).read_line(&mut line)?;
    let mut bootstrap: Bootstrap = serde_json::from_str(&line)?;
    let root = &bootstrap.application_directory;
    if !root.is_absolute() {
        return Err("无效的后台数据目录".into());
    }
    let _owner = ipc::claim(root)?;
    let started_at_ms = jiff::Timestamp::now().as_millisecond();
    let sources = std::mem::take(&mut bootstrap.legacy_directories);
    let _migration = codexly_service::app_data_migration::prepare(root, &sources)?;
    let catalog = LocalCatalog::at(root)?;
    if bootstrap.migrate_instructions
        && let Some(home) = root.parent()
        && codexly_service::local_catalog::migrate_global_instructions(root, home)
            .await
            .is_err()
    {
        eprintln!("旧全局指令导入失败，原文件已保留");
    }
    let cursor = catalog.change_cursor().await?;
    let idle = Duration::from_millis(bootstrap.idle_timeout_ms.unwrap_or(120_000).max(100));
    let (teardown, mut teardown_rx) = tokio::sync::mpsc::channel(1);
    let shared = Arc::new(Backend {
        started_at_ms,
        teardown,
        bootstrap,
        catalog: catalog.clone(),
        activity: Default::default(),
        settings_write: Mutex::default(),
        connections: Default::default(),
        legacy_drafts: Default::default(),
        legacy_questions: Default::default(),
        updates: Default::default(),
        diagnostics: Arc::default(),
        receipts: Default::default(),
        events: broadcast::channel(128).0,
        native_events: broadcast::channel(128).0,
        streams: Arc::default(),
        host: Default::default(),
        plan_wake: Default::default(),
    });
    let config = internal_config(&shared.bootstrap);
    let state = Server::attach(shared.clone(), config, PathBuf::new()).await;
    // 后台调度和私有入口均不继承首个唤醒者的工作区、会话或网络配置。
    let local = router(state.clone(), None).merge(native::routes(state.clone()));
    catalog.recover_interrupted_tasks().await?;
    catalog.unify_plans()?;
    let events = shared.events.clone();
    let watcher = tokio::spawn(async move {
        catalog
            .observe_changes(cursor, |change| {
                let _ = events.send(change);
            })
            .await
    });
    let uploads = tokio::spawn(attachments::collect(state.clone()));
    let stop = CancellationToken::new();
    let scheduler = tokio::spawn(plans::schedule(state.clone(), stop.clone()));
    let mut listener = ipc::Listener::publish(&shared.bootstrap.application_directory)?;
    let signal = cli::signal()?;
    let mut connections = JoinSet::new();
    let gateways = Gateways::default();
    let idle = shared.activity.idle(&shared, idle);
    tokio::pin!(signal, idle);
    *announced = true;
    let _ = ready(Ok(()));
    let _teardown = loop {
        tokio::select! {
            _ = &mut signal => break None,
            _ = &mut idle => break None,
            Some(stream) = teardown_rx.recv() => break Some(stream),
            Some(_) = connections.join_next() => {}
            accepted = listener.socket.accept(), if connections.len() < 2048 => {
                match accepted {
                    Ok(stream) => { connections.spawn(connection(shared.clone(), gateways.clone(), local.clone(), listener.endpoint, stream, stop.clone())); }
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        }
    };
    // 先撤销入口，保留所有权直到在途计划、宿主与中断恢复完成。
    drop(listener);
    stop.cancel();
    // 空闲时已停止接受连接，无在途业务。让原入口收完配对状态再释放所有权。
    if shared.activity.active.borrow().is_none() {
        let _ = timeout(Duration::from_secs(1), async {
            while !gateways.lock().await.is_empty() {
                if connections.join_next().await.is_none() {
                    break;
                }
            }
        })
        .await;
    }
    connections.shutdown().await;
    watcher.abort();
    uploads.abort();
    let _ = timeout(Duration::from_secs(2), scheduler).await;
    state.host.close().await;
    Ok(())
}
