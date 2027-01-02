//! 一个本机入口独占其 LAN 监听。设置请求按顺序执行，本机转发与管理互不等待。
use super::*;
use crate::web_access::{Change, Reply};
use std::net::Ipv4Addr;

#[derive(Clone, Default, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    lan_enabled: bool,
    allow_external_files: bool,
    verifier: Option<access::Verifier>,
}

impl Saved {
    async fn read(path: &std::path::Path) -> io::Result<Self> {
        match tokio::fs::symlink_metadata(path).await {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Ok(meta) if meta.is_file() && meta.len() <= 4096 => (),
            Err(e) => return Err(e),
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
        let saved: Self = serde_json::from_slice(&tokio::fs::read(path).await?)?;
        if saved.lan_enabled && saved.verifier.is_none() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(saved)
    }

    async fn write(&self, path: PathBuf) -> io::Result<()> {
        let bytes = serde_json::to_vec(self)?;
        tokio::task::spawn_blocking(move || {
            autostart::write(&path, &bytes)
                .map_err(|_| io::Error::other("Web settings unavailable"))
        })
        .await?
    }
}

pub(super) struct Network {
    config: Config,
    saved: Saved,
    path: Option<PathBuf>,
    local_port: u16,
    preferred_port: u16,
    listener: Option<Listener>,
    revision: Uuid,
}

impl Network {
    pub async fn new(
        config: &Config,
        cli: Option<&cli::Cli>,
        local_port: u16,
        socket: Option<TcpListener>,
    ) -> entry::Result<Self> {
        // 显式 --lan、托管登录项和端口冲突后的临时实例不覆盖普通入口的持久授权。
        // 工作区隔离启动不能影响无范围限制的入口，反向代理不提供管理接口。
        let path = if config.desktop_web {
            // 桌面入口与独立 CLI 各自持有授权。即使默认端口被占用，桌面仍恢复自己的选择。
            Some(
                config
                    .application_directory
                    .join(".web-access-v1-desktop.json"),
            )
        } else if cli.is_some_and(|c| c.managed.is_none())
            && config.access.is_none()
            && config.allowed_hosts.is_empty()
            && config.port == local_port
        {
            let scope = autostart::hash(&serde_json::to_value(&config.workspace_roots)?);
            Some(
                config
                    .application_directory
                    .join(format!(".web-access-v1-{local_port}-{scope}.json")),
            )
        } else {
            None
        };
        let saved = if let Some(path) = &path {
            Saved::read(path)
                .await
                .map_err(|_| "无法读取 Web 访问设置，请检查文件和权限")?
        } else {
            Saved {
                lan_enabled: socket.is_some(),
                allow_external_files: config.allow_external_files,
                verifier: None,
            }
        };
        let preferred_port = if let Some(socket) = &socket {
            socket.local_addr()?.port()
        } else {
            local_port.checked_add(1).unwrap_or(0)
        };
        let mut network = Self {
            config: config.clone(),
            saved,
            path,
            local_port,
            preferred_port,
            listener: None,
            revision: Uuid::new_v4(),
        };
        if network.saved.lan_enabled {
            network.listener = Some(network.start(&network.saved, socket, cli).await?);
        }
        Ok(network)
    }

    fn access(&self, saved: &Saved) -> Option<access::Access> {
        if let Some(verifier) = &saved.verifier {
            Some(access::Access {
                pairing_code: access::Credential::Saved(verifier.clone()),
                session_ttl_ms: self.config.access.as_ref().and_then(|a| a.session_ttl_ms),
            })
        } else {
            self.config.access.clone()
        }
    }

    async fn start(
        &self,
        saved: &Saved,
        socket: Option<TcpListener>,
        cli: Option<&cli::Cli>,
    ) -> io::Result<Listener> {
        let access = self.access(saved).ok_or(io::ErrorKind::PermissionDenied)?;
        if saved.allow_external_files && !self.config.workspace_roots.is_empty() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let host = Ipv4Addr::UNSPECIFIED;
        let socket = match socket {
            Some(socket) => socket,
            None => bind(host, self.preferred_port, true).await?,
        };
        let config = Config {
            host,
            access: Some(access),
            allow_external_files: saved.allow_external_files,
            ..self.config.clone()
        };
        Listener::new(socket, config, cli, false, None).await
    }

    pub fn lan(&self) -> Option<&Config> {
        self.listener
            .as_ref()
            .map(|listener| &listener.gateway.config)
    }

    fn respond(&self, respond: tokio::sync::oneshot::Sender<Reply>) {
        let port = self.lan().map(|config| config.port);
        let mut body = json!({
            "enabled":true, "localUrl":format!("http://127.0.0.1:{}", self.local_port),
            "lanPort": port, "lanUrls":[], "passwordSet":self.saved.verifier.is_some() || self.config.access.is_some(),
            "allowExternalFiles":self.saved.allow_external_files,
            "workspaceRestricted":!self.config.workspace_roots.is_empty(),
            "persistent":self.path.is_some(),"revision":self.revision,
        });
        // 查询系统网卡可能很慢。只在读取设置时运行，交出无密钥的状态副本后立即恢复接收连接。
        tokio::spawn(async move {
            if let Some(port) = port {
                body["lanUrls"] = json!(entry::lan_urls(port).await);
            }
            let _ = respond.send(Reply { status: 200, body });
        });
    }

    async fn update(&mut self, change: Change, cli: Option<&cli::Cli>) -> Result<(), Reply> {
        if change.revision != self.revision {
            return Err(Reply::error(409, "WEB_ACCESS_CONFLICT"));
        }
        let invalid = || Reply::error(400, "INVALID_REQUEST");
        let unavailable = |_| Reply::unavailable();
        if change.allow_external_files.is_none()
            && change.password.is_none()
            && change.lan_enabled.is_none()
        {
            return Err(invalid());
        }
        let mut next = self.saved.clone();
        let rotate = change.password.is_some();
        if let Some(password) = change.password {
            start_options::password(&password).map_err(|_| invalid())?;
            next.verifier = Some(access::Verifier::new(password).await.map_err(unavailable)?);
        }
        if let Some(allow) = change.allow_external_files {
            if allow && !self.config.workspace_roots.is_empty() {
                return Err(Reply::error(403, "ACCESS_DENIED"));
            }
            next.allow_external_files = allow;
        }
        next.lan_enabled = change.lan_enabled.unwrap_or(next.lan_enabled);
        if next.lan_enabled && self.access(&next).is_none() {
            return Err(invalid());
        }

        // 先占住新端口，但在配置原子落盘前不接受流量。失败时旧入口和配对继续有效。
        let prepared = if next.lan_enabled && self.listener.is_none() {
            Some(self.start(&next, None, cli).await.map_err(unavailable)?)
        } else {
            None
        };
        if let Some(path) = &self.path {
            next.write(path.clone()).await.map_err(unavailable)?;
        }
        let access = self.access(&next);
        if !next.lan_enabled {
            if let Some(mut listener) = self.listener.take() {
                listener.stop(false).await;
            }
        } else if let Some(listener) = prepared {
            self.listener = Some(listener);
        } else if let (Some(listener), Some(access)) = (&mut self.listener, access)
            && (rotate || self.saved.allow_external_files != next.allow_external_files)
        {
            listener
                .reconfigure(access, next.allow_external_files, rotate)
                .await;
        }
        self.saved = next;
        self.revision = Uuid::new_v4();
        Ok(())
    }

    pub async fn run(
        &mut self,
        cli: &mut Option<cli::Cli>,
        mut requests: tokio::sync::mpsc::Receiver<web_access::Request>,
    ) -> io::Result<()> {
        loop {
            tokio::select! {
                result = async {
                    match &mut self.listener {
                        Some(listener) => listener.run().await,
                        None => std::future::pending().await,
                    }
                } => return result,
                Some((change, respond)) = requests.recv() => {
                    if respond.is_closed() { continue; }
                    if let Some(change) = change {
                        if let Err(error) = self.update(change, cli.as_ref()).await {
                            let _ = respond.send(error);
                            continue;
                        }
                        if let Some(cli) = cli.as_mut() {
                            cli.network(self.lan().map(|c| c.port)).await;
                        }
                    }
                    self.respond(respond);
                }
            }
        }
    }

    pub async fn stop(self) {
        if let Some(mut listener) = self.listener {
            listener.stop(false).await;
        }
    }
}
