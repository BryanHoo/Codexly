use super::*;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    process::Stdio,
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    process::Command,
    task::JoinSet,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct Cli {
    pub color: bool,
    pub open_browser: bool,
    pub lan_urls: Vec<String>,
    pub session_ttl: Option<String>,
    pub show_code: bool,
    pub managed: Option<Managed>,
    pub journal: PathBuf,
    pub stop: CancellationToken,
}

pub struct Managed {
    pub root: PathBuf,
    pub state: Value,
    pub controller: Option<tokio::task::JoinHandle<()>>,
}

impl Managed {
    fn publish(&self) -> io::Result<()> {
        // 与管理命令共用私有目录和原子替换协议，读者只能看到完整的状态。
        autostart::write(
            &self.root.join("runtime.json"),
            self.state.to_string().as_bytes(),
        )
        .map_err(|e| io::Error::other(e.to_string()))
    }

    async fn publish_phase(
        &mut self,
        port: Option<u16>,
        stop: CancellationToken,
    ) -> io::Result<()> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        self.state["pid"] = json!(std::process::id());
        self.state["controlPort"] = json!(listener.local_addr()?.port());
        self.state["port"] = json!(port);
        self.state["phase"] = json!(if port.is_some() { "ready" } else { "starting" });
        let mut public = self
            .state
            .as_object()
            .ok_or(io::ErrorKind::InvalidData)?
            .clone();
        let Some(Value::String(token)) = public.remove("token") else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        public.remove("controlPort");
        self.publish()?;
        if let Some(previous) = self.controller.take() {
            previous.abort();
        }
        self.controller = Some(tokio::spawn(control(
            listener,
            token,
            format!("{}\n", Value::Object(public)),
            stop,
        )));
        Ok(())
    }
}

// 限制本机控制连接的并发、帧长和等待时间。停止期间仍应答状态查询，直到资源回收完成。
async fn control(listener: TcpListener, token: String, response: String, stop: CancellationToken) {
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            result = listener.accept(), if clients.len() < 16 => {
                let Ok((socket,_))=result else {stop.cancel();return};
                let token = token.clone();
                let response = response.clone();
                let stop = stop.clone();
                clients.spawn(async move {
                    let _ = timeout(Duration::from_millis(1500), request(socket,&token,&response,stop)).await;
                });
            }
            _ = clients.join_next(), if !clients.is_empty()=>{}
        }
    }
}

async fn request(
    mut socket: TcpStream,
    token: &str,
    response: &str,
    stop: CancellationToken,
) -> io::Result<()> {
    let mut frame = Vec::new();
    BufReader::new((&mut socket).take(1024))
        .read_until(b'\n', &mut frame)
        .await?;
    if !frame.ends_with(b"\n") {
        return Ok(());
    }
    let msg: Value = serde_json::from_slice(&frame)?;
    let Some(supplied) = msg["token"].as_str() else {
        return Ok(());
    };
    if !bool::from(supplied.as_bytes().ct_eq(token.as_bytes()))
        || !matches!(msg["action"].as_str(), Some("status" | "stop"))
    {
        return Ok(());
    }
    socket.write_all(response.as_bytes()).await?;
    if msg["action"] == "stop" {
        stop.cancel()
    }
    Ok(())
}

fn log(path: &Path, mut item: Value) -> io::Result<()> {
    item["component"] = json!("application");
    item["pid"] = json!(std::process::id());
    let line = format!("{} {item}\n", jiff::Timestamp::now());
    #[cfg(unix)]
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    if fs::symlink_metadata(path).is_ok_and(|meta| !meta.is_file()) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    if fs::metadata(path).is_ok_and(|meta| meta.len() + line.len() as u64 > 1024 * 1024) {
        fs::rename(path, path.with_extension("log.1"))?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        options.mode(0o600);
        if let Some(parent) = path.parent() {
            if !parent.symlink_metadata()?.is_dir() {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
        }
    }
    let mut file = options.open(path)?;
    #[cfg(unix)]
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(line.as_bytes())
}

impl Cli {
    // 数据迁移和宿主握手也可能耗时，准备期间先开放私有控制端口，不对外公布 HTTP 地址。
    pub async fn begin(&mut self) -> io::Result<()> {
        if let Some(managed) = &mut self.managed {
            managed.publish_phase(None, self.stop.clone()).await?;
        }
        Ok(())
    }

    pub fn storage_failed(&self, directory: &Path, error: &io::Error) {
        if let Some(managed) = &self.managed {
            // 只记录目录末段和错误分类，避免在托管日志泄露启动参数、路径和 SQL 内容。
            let _ = log(
                &managed.root.join("service.log"),
                json!({
                    "event":"web_storage_failed",
                    "directory": directory.file_name().and_then(|name| name.to_str()),
                    "kind": format!("{:?}",error.kind())
                }),
            );
        }
    }

    pub async fn ready(
        &mut self,
        config: &Config,
        port: u16,
        stop: CancellationToken,
    ) -> io::Result<()> {
        if let Some(managed) = &mut self.managed {
            managed.publish_phase(Some(port), stop).await?;
            self.journal = managed.root.join("service.log");
        } else {
            let dir = config.application_directory.join("logs");
            self.journal = dir.join(format!("web-{port}.log"));
            let _ = fs::create_dir_all(dir);
        }
        if log(&self.journal, json!({"event":"web_app_started"})).is_err() {
            eprintln!("[警告] 无法写入 Web 诊断日志，运行期间仍可导出诊断。");
        }
        if self.managed.is_none() {
            self.announce(config, port);
        }
        Ok(())
    }

    fn announce(&self, config: &Config, port: u16) {
        let label = |name: &str, color: u8| {
            if self.color {
                format!("\x1b[{color}m[{name}]\x1b[0m")
            } else {
                format!("[{name}]")
            }
        };
        let warning = label("警告", 33);
        let info = label("信息", 36);
        if config.port != port {
            eprintln!(
                "{warning} 端口 {} 已被占用，已自动切换到端口 {port}。",
                config.port
            );
        }
        println!("{} Codexly 已启动", label("成功", 32));
        if let Some(access) = &config.access {
            eprintln!("{warning} 局域网模式使用未加密的 HTTP，请仅在可信网络中使用。");
            if config.allow_external_files {
                eprintln!(
                    "{warning} 已允许所有配对设备读取、下载和修改本机账户可访问的项目外文件。"
                );
            }
            if self.lan_urls.is_empty() {
                eprintln!("{warning} 未找到可用的局域网 IPv4 地址，服务仍在运行。");
            } else {
                println!("{info} 局域网访问地址:");
                for url in &self.lan_urls {
                    if let Some((host, _)) = url.rsplit_once(':') {
                        println!("  {host}:{port}");
                    }
                }
            }
            if self.show_code {
                println!("{info} 配对码: {}", access.pairing_code);
            } else {
                println!("{info} 已使用自定义访问密码（不会在终端回显）。");
            }
            if let Some(ttl) = &self.session_ttl {
                println!("{info} 会话有效期: {ttl}（固定期限，不自动续期）");
            } else {
                println!("{info} 会话有效期: 永不过期（仅当前进程）");
            }
            if self.show_code {
                println!("{info} 重启 Codexly 后，当前配对码和所有局域网会话将失效。");
            } else {
                println!("{info} 重启 Codexly 后，所有局域网会话将失效；固定访问密码保持有效。");
            }
        } else {
            let url = format!("http://127.0.0.1:{port}");
            println!("{info} 访问地址: {url}");
            if self.open_browser {
                tokio::spawn(async move {
                    if !open_browser(&url).await {
                        eprintln!("{warning} 无法自动打开浏览器，请手动访问上述地址。");
                    }
                });
            }
        }
    }

    pub fn stopping(&self, signal: Option<&str>) {
        let mut item = json!({"event":"web_app_stopping"});
        if let Some(signal) = signal {
            item["signal"] = json!(signal);
        }
        let _ = log(&self.journal, item);
    }

    pub fn finish(&mut self, success: bool) -> io::Result<()> {
        if let Some(managed) = &mut self.managed {
            managed.state["phase"] = json!(if success { "stopped" } else { "failed" });
            if !success {
                managed.state["error"] = json!("Rust Web Server 启动或运行失败");
            }
            managed.publish()?;
            self.journal = managed.root.join("service.log");
        }
        if !self.journal.as_os_str().is_empty() {
            let event = if success {
                "web_app_stopped"
            } else {
                "web_app_cleanup_failed"
            };
            log(&self.journal, json!({"event":event}))?;
        }
        Ok(())
    }
}

async fn open_browser(url: &str) -> bool {
    #[cfg(target_os = "macos")]
    let commands: &[&[&str]] = &[&["open"]];
    #[cfg(windows)]
    let commands: &[&[&str]] = &[&["rundll32.exe", "url.dll,FileProtocolHandler"]];
    #[cfg(not(any(windows, target_os = "macos")))]
    let commands: &[&[&str]] = &[&["xdg-open"], &["gio", "open"], &["sensible-browser"]];
    for args in commands {
        let Ok(mut child) = Command::new(args[0])
            .args(&args[1..])
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            continue;
        };
        match timeout(Duration::from_millis(500), child.wait()).await {
            Ok(Ok(status)) if status.success() => return true,
            Err(_) => {
                let _ = child.wait().await;
                return true;
            }
            _ => {}
        }
    }
    false
}

#[cfg(unix)]
pub fn signal() -> io::Result<impl Future<Output = &'static str>> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    Ok(async move {
        tokio::select! {
            _ = term.recv() => "SIGTERM",
            _ = interrupt.recv() => "SIGINT",
        }
    })
}

#[cfg(windows)]
pub fn signal() -> io::Result<impl Future<Output = &'static str>> {
    let mut interrupt = tokio::signal::windows::ctrl_c()?;
    Ok(async move {
        interrupt.recv().await;
        "SIGINT"
    })
}
