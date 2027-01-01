//! v1 私有配置与系统登记分开保存。操作锁只覆盖管理事务，运行锁随服务进程释放。
mod platform;
use crate::{
    entry::{Result, Runtime, lan_urls},
    start_options::{Mode, Parsed, options},
    update_registry,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{sleep, timeout},
};

struct Paths {
    root: PathBuf,
    file: PathBuf,
    id: String,
}

pub(super) fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("路径无效")?)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    for attempt in 0..=7 {
        match tmp.persist(path) {
            Ok(_) => return Ok(()),
            Err(e)
                if cfg!(windows)
                    && attempt < 7
                    && matches!(e.error.raw_os_error(), Some(5 | 32 | 33)) =>
            {
                tmp = e.file;
                std::thread::sleep(Duration::from_millis(25 << attempt));
            }
            Err(e) => return Err(e.error.into()),
        }
    }
    unreachable!()
}
fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
fn private(path: &Path, dir: bool) -> Result<()> {
    let meta = path.symlink_metadata()?;
    if !(if dir { meta.is_dir() } else { meta.is_file() }) {
        return Err("自启动路径类型无效".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0
            || meta.uid() != env::home_dir().ok_or("用户目录无效")?.metadata()?.uid()
        {
            return Err("请检查自启动目录所有者和私有权限".into());
        }
    }
    Ok(())
}
fn lock(path: PathBuf) -> Result<fs::File> {
    let mut f = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        f.mode(0o600);
    }
    let file = f.create(true).truncate(false).write(true).open(path)?;
    file.try_lock()
        .map_err(|_| "另一个自启动操作或实例正在运行")?;
    Ok(file)
}
pub(super) fn hash(config: &Value) -> String {
    Sha256::digest(config.to_string())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn validate(config: &Value, home: &Path) -> Result<Parsed> {
    let valid = |v: &Value| v.as_str().is_some_and(|s| Path::new(s).is_absolute());
    if config["version"] != 1
        || !valid(&config["node"])
        || !valid(&config["cli"])
        || config["home"] != json!(home)
        || !config["environment"]
            .as_object()
            .is_some_and(|env| env.iter().all(|(k, v)| k == "PATH" && v.is_string()))
        || config["start"]["workspaceRoots"]
            .as_array()
            .is_some_and(|a| !a.iter().all(valid))
        || !(config["linuxTarget"].is_null()
            || matches!(
                config["linuxTarget"].as_str(),
                Some("graphical-session.target" | "default.target")
            ))
    {
        return Err("自启动配置无效或版本不兼容".into());
    }
    Ok(options(Mode::Managed, &[], Some(config["start"].clone()))?)
}
impl Paths {
    fn read(&self, home: &Path) -> Result<Option<Value>> {
        let path = self.root.join("config.json");
        if !path.try_exists()? {
            return Ok(None);
        }
        private(&self.root, true)?;
        private(&path, false)?;
        let config = serde_json::from_slice(&fs::read(path)?).map_err(|_| "无法读取自启动配置")?;
        validate(&config, home)?;
        Ok(Some(config))
    }

    fn state(&self) -> Option<Value> {
        let path = self.root.join("runtime.json");
        private(&self.root, true).ok()?;
        private(&path, false).ok()?;
        serde_json::from_slice(&fs::read(path).ok()?).ok()
    }
    async fn query(&self, action: &str) -> Option<Value> {
        let state = self.state()?;
        if !matches!(state["phase"].as_str(), Some("starting" | "ready")) {
            return None;
        }
        let port = u16::try_from(state["controlPort"].as_u64()?).ok()?;
        let token = state["token"].as_str()?;
        if token.len() != 64 || !token.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        timeout(Duration::from_millis(1500), async {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.ok()?;
            stream
                .write_all(format!("{}\n", json!({"token":token,"action":action})).as_bytes())
                .await
                .ok()?;
            let mut data = vec![];
            stream.take(8192).read_to_end(&mut data).await.ok()?;
            let value: Value = serde_json::from_slice(&data).ok()?;
            (value["pid"] == state["pid"] && value["startedAt"] == state["startedAt"])
                .then_some(value)
        })
        .await
        .ok()
        .flatten()
    }
    async fn change(&self, restart: bool) -> Result<()> {
        if restart && !self.enabled().await? {
            return Err("自启动未启用，请先运行 autostart enable".into());
        }
        if self.query("stop").await.is_some() {
            timeout(Duration::from_secs(20), async {
                while self.query("status").await.is_some() {
                    sleep(Duration::from_millis(100)).await
                }
            })
            .await
            .map_err(|_| "后台服务未完成退出")?;
        }
        let old = self.state().unwrap_or_default();
        self.service(restart).await?;
        if !restart {
            println!("已停用登录自启动，保留配置。");
            return Ok(());
        }
        println!("正在等待后台服务就绪，最多等待 120 秒。");
        timeout(Duration::from_secs(120), async {
            loop {
                if let Some(live) = self.query("status").await
                    && live["phase"] == "ready"
                    && live["startedAt"] != old["startedAt"]
                {
                    let local = live["localPort"]
                        .as_u64()
                        .or_else(|| live["port"].as_u64())
                        .ok_or("缺少本机端口")?;
                    println!("后台服务已就绪：http://127.0.0.1:{local}");
                    return Ok(());
                }
                if let Some(s) = self.state()
                    && s["phase"] == "failed"
                    && s["startedAt"] != old["startedAt"]
                {
                    return Err("后台服务启动失败，请查看 autostart logs".into());
                }
                sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .map_err(|_| "等待超时，请查看 autostart status")?
    }

    async fn register(&self, mut config: Value, previous: Option<&Value>) -> Result<()> {
        let path = self.root.join("config.json");
        let old = if self.file.try_exists()? {
            Some(fs::read(&self.file)?)
        } else {
            None
        };
        let enabled = self.enabled().await?;
        let bytes = self.render(&mut config).await?;
        write(&path, &serde_json::to_vec_pretty(&config)?)?;
        if let Err(err) = self.install(&bytes, true).await {
            // 恢复原始登记内容，旧版可能指向另一套 Node 或不同的登录目标。
            let restored = match previous {
                Some(v) => write(&path, &serde_json::to_vec_pretty(v)?),
                None => remove(&path).map_err(Into::into),
            };
            let service = match old {
                Some(data) => self.install(&data, enabled).await,
                None => self.service(false).await,
            };
            if restored.is_err() || service.is_err() {
                return Err("登记失败且回滚未完成，请检查 autostart status".into());
            }
            return Err(err);
        }
        Ok(())
    }
}

pub async fn run(mut rt: Runtime, args: &[String]) -> Result<()> {
    let Some((cmd, extra)) = args.split_first() else {
        print!("{}", include_str!("../help/autostart.txt"));
        return Ok(());
    };
    let known = matches!(
        cmd.as_str(),
        "enable" | "repair" | "status" | "credentials" | "logs" | "restart" | "disable" | "run"
    );
    if (extra.is_empty() && matches!(cmd.as_str(), "-h" | "--help"))
        || (known && extra.len() == 1 && matches!(extra[0].as_str(), "-h" | "--help"))
    {
        print!("{}", include_str!("../help/autostart.txt"));
        return Ok(());
    }
    if !known || (!extra.is_empty() && !matches!(cmd.as_str(), "run" | "enable" | "repair")) {
        return Err("未知自启动命令或选项".into());
    }
    let mut paths = Paths::new(&rt.home).await?;
    if cmd == "run" {
        if extra.len() != 2 || extra[0] != "--config" {
            return Err("内部入口需要 --config <绝对路径>".into());
        }
        let path = Path::new(&extra[1]);
        if !path.is_absolute()
            || path.file_name() != Some("config.json".as_ref())
            || path
                .components()
                .any(|c| c == std::path::Component::ParentDir)
        {
            return Err("自启动配置路径无效".into());
        }
        paths.root = path.parent().ok_or("配置目录无效")?.into();
        let config = paths.read(&rt.home)?.ok_or("自启动配置不存在")?;
        let parsed = validate(&config, &rt.home)?;
        let _lock = lock(paths.root.join("instance.lock"))?;
        if paths.query("status").await.is_some() {
            return Err("自启动实例已在运行".into());
        }
        rt.node = PathBuf::from(config["node"].as_str().ok_or("Node 路径无效")?);
        rt.version = config["nodeVersion"].as_str().map(str::to_owned);
        let mut token = [0u8; 32];
        getrandom::fill(&mut token).map_err(|_| "生成令牌失败")?;
        let state = json!({
            "token":token.iter().map(|b|format!("{b:02x}")).collect::<String>(),
            "phase":"starting",
            "pid":std::process::id(),
            "startedAt":jiff::Timestamp::now().to_string(),
            "lan":config["start"]["lan"]==true,
            "configHash":hash(&config)
        });
        let managed = crate::cli::Managed {
            root: paths.root.clone(),
            state: state.clone(),
            controller: None,
        };
        let result = rt
            .serve(
                parsed,
                Some(managed),
                config["environment"]["PATH"].as_str().map(str::to_owned),
            )
            .await;
        if result.is_err()
            && paths
                .state()
                .is_none_or(|v| v["startedAt"] != state["startedAt"])
        {
            let mut failure = state;
            failure["phase"] = json!("failed");
            failure["error"] = json!("后台初始化失败，请检查安装");
            write(
                &paths.root.join("runtime.json"),
                &serde_json::to_vec(&failure)?,
            )?;
        }
        return result;
    }
    if cmd == "logs" {
        let file = paths.root.join("service.log");
        if file.try_exists()? {
            private(&paths.root, true)?;
            private(&file, false)?;
            let mut f = fs::File::open(file)?;
            f.seek(io::SeekFrom::Start(
                f.metadata()?.len().saturating_sub(65536),
            ))?;
            let mut data = vec![];
            f.take(65536).read_to_end(&mut data)?;
            print!("{}", String::from_utf8_lossy(&data));
        }
        return Ok(());
    }
    if cmd == "credentials" {
        let config = paths.read(&rt.home)?.unwrap_or_default();
        println!(
            "{}",
            config["start"]["lanPassword"]
                .as_str()
                .ok_or("尚未配置 LAN 自启动密码")?
        );
        return Ok(());
    }
    if cmd == "status" {
        let config = paths.read(&rt.home)?;
        let live = paths.query("status").await.unwrap_or_default();
        println!(
            "登录自启动: {}\n运行状态: {}\n配置: {}\n日志: {}\n系统服务: {}",
            if paths.enabled().await? {
                "已启用"
            } else {
                "未启用"
            },
            match live["phase"].as_str() {
                Some("ready") => "已就绪",
                Some("starting") => "启动中",
                _ => "未运行",
            },
            paths.root.join("config.json").display(),
            paths.root.join("service.log").display(),
            paths.file.display()
        );
        if cfg!(windows) {
            let task = paths.windows_state().await?;
            if !task.is_null() {
                println!(
                    "任务状态: {}，最后结果: {}",
                    task["state"], task["lastResult"]
                );
            }
        }
        if let Some(config) = config {
            println!(
                "下次启动模式: {}，起始端口: {}",
                if config["start"]["lan"] == true {
                    "LAN"
                } else {
                    "本机"
                },
                config["start"]["port"]
            );
            if !live.is_null() && live["configHash"] != hash(&config) {
                eprintln!("配置尚未应用，请运行 autostart restart")
            }
            if ["cli", "node"]
                .iter()
                .any(|k| !config[k].as_str().is_some_and(|s| Path::new(s).is_file()))
            {
                eprintln!("启动文件不存在，请运行 autostart repair")
            }
        }
        if let Some(port) = live["port"].as_u64() {
            let local = live["localPort"].as_u64().unwrap_or(port);
            println!(
                "PID: {}，启动时间: {}\nhttp://127.0.0.1:{local}",
                live["pid"], live["startedAt"]
            );
            if live["lan"] == true {
                let port = live["lanPort"].as_u64().unwrap_or(port);
                println!("{}", lan_urls(port as u16).await.join("\n"))
            }
        } else if paths.state().is_some_and(|v| v["phase"] == "failed") {
            eprintln!("上次启动异常，请查看 autostart logs")
        }
        return Ok(());
    }
    let pending = options(
        if cmd == "enable" {
            Mode::Enable
        } else {
            Mode::Repair
        },
        extra,
        None,
    )?;
    if matches!(cmd.as_str(), "enable" | "repair") {
        let exe = env::current_exe()?;
        let (_, prefix) = update_registry::installation(&exe, &update_registry::app_version()?)
            .ok_or("请使用 npm 全局安装后配置自启动")?;
        if !rt.node.is_absolute() || !rt.node.is_file() {
            return Err("请通过全局 codexly 命令登记".into());
        }
        let global = crate::package_update::global_root(&rt.node).await?;
        let modules = if cfg!(windows) {
            "node_modules"
        } else {
            "lib/node_modules"
        };
        if global.canonicalize()? != prefix.join(modules).canonicalize()? {
            return Err("当前 CLI 不属于该 Node 的全局安装".into());
        }
        rt.host().await?;
    }
    let mut dir = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.recursive(true).create(&paths.root)?;
    private(&paths.root, true)?;
    paths.secure().await?;
    let _guard = lock(paths.root.join("management.lock"))?;
    // 先确认保存的配置可用，避免错误的 restart 关闭仍在正常工作的实例。
    if cmd == "restart" {
        paths.read(&rt.home)?.ok_or("自启动配置不存在")?;
        rt.host().await?;
    }
    if matches!(cmd.as_str(), "disable" | "restart") {
        return paths.change(cmd == "restart").await;
    }
    let old = paths.read(&rt.home)?;
    let mut config = if cmd == "repair" {
        old.clone().ok_or("没有可修复的配置")?
    } else {
        let mut start = json!(pending.options);
        if let Some(obj) = start.as_object_mut() {
            obj.retain(|_, v| !v.is_null());
        }
        if pending.generated
            && let Some(code) = old
                .as_ref()
                .and_then(|c| c["start"]["lanPassword"].as_str())
        {
            start["lanPassword"] = json!(code)
        }
        if let Some(roots) = start
            .get_mut("workspaceRoots")
            .and_then(Value::as_array_mut)
        {
            for root in roots {
                *root = json!(std::path::absolute(root.as_str().ok_or("工作区无效")?)?)
            }
        }
        json!({"version":1,"home":rt.home,"start":start})
    };
    config["node"] = json!(rt.node);
    config["nodeVersion"] = json!(rt.version);
    config["cli"] = json!(rt.dist.join("cli.js"));
    config["environment"] = env::var("PATH")
        .map(|p| json!({"PATH":p}))
        .unwrap_or(json!({}));
    validate(&config, &rt.home)?;
    paths.register(config.clone(), old.as_ref()).await?;
    println!("已配置登录自启动，默认不打开浏览器。");
    if config["start"]["lan"] == true {
        println!("使用 autostart credentials 查看 LAN 密码。")
    }
    if config["start"]["allowExternalFiles"] == true {
        eprintln!("已允许配对设备读取、下载和修改项目外文件。")
    }
    if pending.now {
        paths.change(true).await?
    } else {
        println!("配置将在下次登录或 autostart restart 后生效。")
    }
    Ok(())
}
