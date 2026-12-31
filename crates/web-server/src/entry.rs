//! npm 仅传入启动元数据。所有路径相对于当前原生程序解析，登录项不执行配置里的脚本。
use super::*;
use start_options::{Mode, options};
use std::{
    env,
    ffi::OsString,
    io::{IsTerminal, Write},
    path::Path,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    time::timeout,
};
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub struct Runtime {
    pub home: PathBuf,
    pub dist: PathBuf,
    pub node: PathBuf,
    pub version: Option<String>,
}

pub async fn dispatch(kind: &str, raw: Vec<OsString>) -> Result<()> {
    let mut args = raw.into_iter();
    let mut node = PathBuf::new();
    let mut version = None;
    if kind == "--cli" {
        node = args.next().ok_or("缺少 Node 路径")?.into();
        let v = args
            .next()
            .and_then(|s| s.into_string().ok())
            .ok_or("缺少 Node 版本")?;
        if v.trim_start_matches('v')
            .split('.')
            .next()
            .and_then(|n| n.parse::<u32>().ok())
            .unwrap_or(0)
            < 24
        {
            return Err("需要 Node.js 24+".into());
        }
        version = Some(v);
    }
    let mut args = args
        .map(|s| s.into_string().map_err(|_| "命令行编码无效"))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if kind == "--autostart" {
        // 旧 Windows 任务携带 node、cli 两条历史路径，只识别固定形状，绝不调用它们。
        if args.len() != 6
            || args[2..5] != ["autostart", "run", "--config"]
            || !args[..2].iter().all(|s| Path::new(s).is_absolute())
        {
            return Err("旧登录项参数无效".into());
        }
        args.drain(..2);
    } else if kind == "autostart" {
        args.insert(0, "autostart".into())
    }
    let cmd = if args.is_empty() {
        "start".into()
    } else {
        args.remove(0)
    };
    if args.first().is_some_and(|s| s == "--") {
        args.remove(0);
    }
    let help = matches!(args.first().map(String::as_str), Some("-h" | "--help"));
    let rt = Runtime {
        home: env::home_dir().ok_or("无法定位用户目录")?,
        dist: env::current_exe()?.parent().ok_or("缺少程序目录")?.into(),
        node,
        version,
    };
    if cmd == "autostart" {
        return autostart::run(rt, &args).await;
    }
    if (cmd != "start" || help) && args.len() > usize::from(help && !cmd.starts_with('-')) {
        return Err("未知选项".into());
    }
    match (cmd.as_str(), help) {
        ("--help" | "-h", _) => print!("{}", include_str!("help/global.txt")),
        ("version" | "--version" | "-V", false) => {
            println!("Codexly {}", update_registry::app_version()?)
        }
        ("version", true) => print!("{}", include_str!("help/version.txt")),
        ("start", true) => print!("{}", include_str!("help/start.txt")),
        ("doctor", true) => print!("{}", include_str!("help/doctor.txt")),
        ("doctor", false) => {
            let mut input = vec![
                OsString::from(
                    rt.version
                        .as_deref()
                        .unwrap_or_default()
                        .trim_start_matches('v'),
                ),
                rt.host().await?.into_os_string(),
                rt.home.join(".codexly").into_os_string(),
            ];
            input.extend(rt.legacy().into_iter().map(PathBuf::into_os_string));
            doctor::run(input.into_iter()).await?;
        }
        ("start", false) => {
            let parsed = options(Mode::Start, &args, None)?;
            if let Some(code) = rt.update(&args).await? {
                std::process::exit(code)
            }
            rt.serve(parsed, None, None).await?;
        }
        _ => return Err("未知命令".into()),
    }
    Ok(())
}

impl Runtime {
    fn legacy(&self) -> Vec<PathBuf> {
        let from_env = |key: &str, fallback: &str| {
            env::var_os(key)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| self.home.join(fallback))
        };
        let desktop = if cfg!(windows) {
            from_env("APPDATA", "AppData/Roaming")
        } else if cfg!(target_os = "macos") {
            self.home.join("Library/Application Support")
        } else {
            from_env("XDG_DATA_HOME", ".local/share")
        };
        let mut paths = vec![
            from_env("CODEX_HOME", ".codex").join("codexly"),
            self.home.join(".codex/codexly"),
            desktop.join("com.codexly.desktop"),
        ];
        paths.dedup();
        paths
    }

    pub async fn host(&self) -> Result<PathBuf> {
        let root = self.dist.parent().ok_or("安装目录无效")?;
        let version = update_registry::app_version()?.to_string();
        let repair = format!(
            "ACP 宿主缺失、损坏或版本不匹配，请执行 npm install -g --include=optional @bryanhu/codexly@{version}"
        );
        let (os, arch) = diagnostics::platform();
        let name = format!("@bryanhu/codexly-acp-host-{os}-{arch}");
        let app = package_update::manifest(root, "@bryanhu/codexly", &version)
            .map_err(|_| repair.clone())?;
        let local =
            app["optionalDependencies"].is_null() && root.join("pnpm-workspace.yaml").is_file();
        let dir = if local {
            root.join(".artifacts/acp")
        } else {
            if app["optionalDependencies"][&name] != version {
                return Err(repair.into());
            }
            // npm 全局安装嵌套可选依赖，npx 会把它提升到同一 scope。
            let mut dir = root.join("node_modules").join(&name);
            if !dir.exists() && root.ends_with("node_modules/@bryanhu/codexly") {
                dir = root.with_file_name(format!("codexly-acp-host-{os}-{arch}"));
            }
            if !dir.join("package.json").is_file() {
                return Err(format!("缺少或无法读取 ACP 宿主包 {name}@{version}。{repair}").into());
            }
            package_update::host_manifest(&dir, &name, &version)
                .map_err(|_| format!("ACP 宿主版本不匹配。{repair}"))?;
            dir
        };
        let host = dir.join(format!("acp-host{}", env::consts::EXE_SUFFIX));
        if !host.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err(format!("ACP 宿主文件缺失。{repair}").into());
        }
        let version_check = timeout(
            Duration::from_secs(15),
            Command::new(&host)
                .arg("--version")
                .env_remove("CODEXLY_LAN_PASSWORD")
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await;
        if !matches!(version_check,Ok(Ok(out)) if out.status.success()&&String::from_utf8_lossy(&out.stdout).trim()=="codexly-acp-host/1")
        {
            return Err(if local {
                "请在项目根目录运行 pnpm build:acp-host".into()
            } else {
                format!("ACP 宿主未正常响应。{repair}").into()
            });
        }
        Ok(host)
    }

    pub async fn serve(
        &self,
        parsed: start_options::Parsed,
        managed: Option<cli::Managed>,
        path: Option<String>,
    ) -> Result<()> {
        let opts = parsed.options;
        let port = opts.port.ok_or("缺少端口")?;
        let lan = opts.lan == Some(true);
        let workspace_roots: Vec<PathBuf> = opts
            .workspace_roots
            .unwrap_or_default()
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let config = Config {
            idle_timeout_ms: None,
            cli: Some(cli::Cli {
                color: io::stdout().is_terminal() && env::var_os("NO_COLOR").is_none(),
                open_browser: !lan && opts.no_open != Some(true),
                lan_urls: if lan && managed.is_none() {
                    lan_urls(port).await
                } else {
                    vec![]
                },
                session_ttl: opts.session_ttl,
                show_code: parsed.generated,
                managed,
                ..Default::default()
            }),
            application_directory: self.home.join(".codexly"),
            legacy_directories: self.legacy(),
            static_root: self.dist.join("web"),
            standalone_cwd: workspace_roots.first().unwrap_or(&self.home).clone(),
            node: self.node.clone(),
            node_version: self.version.clone(),
            managed_path: path,
            acp_host: self.host().await?,
            acp_host_script: None,
            port,
            host: if lan {
                std::net::Ipv4Addr::UNSPECIFIED
            } else {
                std::net::Ipv4Addr::LOCALHOST
            },
            access: opts.lan_password.map(|pairing_code| access::Access {
                pairing_code,
                session_ttl_ms: parsed.duration,
            }),
            allow_external_files: opts.allow_external_files.unwrap_or(false),
            workspace_roots,
            allowed_hosts: opts.allowed_hosts.unwrap_or_default(),
        };
        start(config).await
    }

    async fn update(&self, args: &[String]) -> Result<Option<i32>> {
        if env::var("CODEXLY_STARTUP_UPDATE_APPLIED").as_deref() == Ok("1") {
            return Ok(None);
        }
        let check = update_registry::startup().await?;
        if check["status"] == "check-failed" {
            eprintln!("[警告] 无法检查 Codexly 更新，将继续启动当前版本。")
        }
        if check["status"] != "available"
            || !io::stdin().is_terminal()
            || !io::stdout().is_terminal()
        {
            return Ok(None);
        }
        let latest = check["latestVersion"].as_str().ok_or("版本无效")?;
        print!("发现 Codexly 新版本 {latest}，是否更新后启动？[y/N] ");
        io::stdout().flush()?;
        let mut answer = String::new();
        io::stdin().read_line(&mut answer)?;
        if !matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
            return Ok(None);
        }
        let (worker_dir, mut child) =
            package_update::launch(&env::current_exe()?, &self.node, latest, true).await?;
        let mut lines = BufReader::new(child.stdout.take().ok_or("无法读取更新进度")?).lines();
        let mut done = false;
        let mut rollback_failed = false;
        while let Some(line) = lines.next_line().await? {
            let msg: Value = serde_json::from_str(&line)?;
            if let Some(p) = msg.get("progress") {
                let label = match p["phase"].as_str() {
                    Some("checking") => "正在确认最新版本",
                    Some("backing-up") => "正在备份当前版本",
                    Some("downloading") => "正在下载更新包",
                    Some("installing") => "正在安装新版本",
                    Some("rolling-back") => "安装失败，正在恢复原版本",
                    Some("completed") => "更新安装完成",
                    _ => continue,
                };
                println!("[更新] {}% {}", p["percent"], label);
            }
            rollback_failed |= msg["error"] == package_update::ROLLBACK_FAILED;
            done = msg["result"]["status"] == "restart-required";
        }
        if !child.wait().await?.success() || !done {
            if rollback_failed {
                return Err("更新失败，未能恢复原版本。请按终端提示查找备份。".into());
            }
            return Err("更新安装失败".into());
        }
        // exec 不运行析构函数，先回收已退出的独立更新进程副本。
        drop(worker_dir);
        let mut restart = std::process::Command::new(&self.node);
        restart
            .arg(self.dist.join("cli.js"))
            .arg("start")
            .args(args)
            .env("CODEXLY_STARTUP_UPDATE_APPLIED", "1");
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            Err(restart.exec().into())
        }
        #[cfg(windows)]
        {
            Ok(Some(restart.status()?.code().unwrap_or(1)))
        }
    }
}

pub async fn lan_urls(port: u16) -> Vec<String> {
    let (program, args): (&str, &[&str]) = if cfg!(windows) {
        (
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-NetIPAddress -AddressFamily IPv4 | ForEach-Object { $_.InterfaceAlias + ' inet ' + $_.IPAddress }",
            ],
        )
    } else if cfg!(target_os = "macos") {
        ("/sbin/ifconfig", &[])
    } else {
        ("ip", &["-o", "-4", "addr", "show", "up"])
    };
    let Ok(Ok(out)) = timeout(
        Duration::from_secs(3),
        Command::new(program)
            .args(args)
            .env_remove("CODEXLY_LAN_PASSWORD")
            .kill_on_drop(true)
            .output(),
    )
    .await
    else {
        return vec![];
    };
    interface_urls(&String::from_utf8_lossy(&out.stdout), port)
}

fn interface_urls(text: &str, port: u16) -> Vec<String> {
    let mut ips = std::collections::BTreeSet::new();
    let mut interface = String::new();
    for line in text.lines() {
        if !line.starts_with(char::is_whitespace) {
            let name = line.split(" inet ").next().unwrap_or_default();
            interface = name
                .split_once(": ")
                .map_or(name, |(before, after)| {
                    if before.bytes().all(|b| b.is_ascii_digit()) {
                        after
                    } else {
                        before
                    }
                })
                .to_lowercase();
        }
        let mut words = line.split_whitespace();
        if !words.any(|s| s == "inet")
            || [
                "awdl", "br", "bridge", "ham", "llw", "lo", "tap", "tun", "utun", "vboxnet",
                "veth", "virbr", "wg", "zt",
            ]
            .iter()
            .any(|prefix| {
                interface.strip_prefix(prefix).is_some_and(|rest| {
                    rest.chars()
                        .next()
                        .is_none_or(|c| c.is_ascii_digit() || "-_.".contains(c))
                })
            })
            || [
                "openvpn",
                "tailscale",
                "vethernet",
                "virtualbox",
                "vmnet",
                "zerotier",
            ]
            .iter()
            .any(|s| interface.contains(s))
        {
            continue;
        }
        if let Some(ip) = words
            .next()
            .and_then(|s| s.split('/').next()?.parse::<std::net::Ipv4Addr>().ok())
            .filter(|ip| ip.is_private())
        {
            ips.insert(ip);
        }
    }
    ips.into_iter()
        .map(|ip| format!("http://{ip}:{port}"))
        .collect()
}

#[cfg(test)]
#[test]
fn private_addresses_from_unix_and_windows_are_sorted_and_deduplicated() {
    let input = "en0: flags=
  inet 192.168.1.9 netmask
utun1: flags=
  inet 10.1.1.2
2: eth0 inet 10.0.0.5/24
vEthernet (WSL) inet 172.20.1.1
Wi-Fi inet 192.168.1.9
WAN inet 8.8.8.8";
    assert_eq!(
        interface_urls(input, 3210),
        ["http://10.0.0.5:3210", "http://192.168.1.9:3210"]
    );
}
