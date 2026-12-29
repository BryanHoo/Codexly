use super::*;
use codexly_service::{acp_process::ProcessGuard, local_catalog::project_path, npm_registry};
use std::{process::Stdio, time::Duration};
use tokio::{
    process::Command,
    time::{Instant, timeout},
};

pub(super) enum Mode<'a> {
    Manual,
    Automatic,
    Repair(&'a mut Value),
}

const CLI: &str = "0.180.0";
const VERIFY: &str = "ACP_AGENT_INSTALL_FAILED:安装包版本或可执行入口无效";
const NPM_ERROR: &str = "ACP_AGENT_INSTALL_FAILED:npm 安装失败（已尝试官方源和国内镜像）";

pub(super) fn inside(root: &Path, file: &Path) -> bool {
    file.is_file()
        && root
            .canonicalize()
            .ok()
            .zip(file.canonicalize().ok())
            .is_some_and(|(root, file)| file.starts_with(root))
}

pub(super) fn manifest(path: &Path) -> Option<Value> {
    if fs::metadata(path).ok()?.len() > 1024 * 1024 {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

// 按 Node 的最近依赖查找顺序核验，禁止误用上层项目或全局安装。
fn dependency(root: &Path, from: &Path, name: &str) -> Option<PathBuf> {
    for dir in from
        .parent()?
        .ancestors()
        .take_while(|d| d.starts_with(root))
    {
        if dir.ends_with("node_modules") {
            continue;
        }
        let path = dir.join("node_modules").join(name).join("package.json");
        if path.exists() {
            return inside(&root.join("node_modules"), &path).then_some(path);
        }
    }
    None
}

fn npm_target() -> (&'static str, &'static str) {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        _ => "linux",
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    (platform, arch)
}

fn is_executable(root: &Path, file: &Path) -> bool {
    #[cfg(unix)]
    if nix::unistd::access(file, nix::unistd::AccessFlags::X_OK).is_err() {
        return false;
    }
    inside(root, file)
}

// npm 可在平台可选依赖下载失败时正常退出。按适配器自身锁定的 SDK 版本核验，
// 从 SDK 所在目录解析原生包，避免顶层同名包掩盖嵌套安装的缺失或版本不符。
pub(super) fn claude_complete(root: &Path, entry: &Path) -> bool {
    const SDK: &str = "@anthropic-ai/claude-agent-sdk";
    let Some(adapter) = dependency(root, entry, "@agentclientprotocol/claude-agent-acp")
        .and_then(|file| manifest(&file))
    else {
        return false;
    };
    let Some(version) = adapter["dependencies"][SDK]
        .as_str()
        .filter(|v| !v.is_empty())
    else {
        return false;
    };
    let Some(sdk) = dependency(root, entry, SDK) else {
        return false;
    };
    if !manifest(&sdk).is_some_and(|data| data["version"] == version)
        || !inside(root, &sdk.with_file_name("sdk.mjs"))
    {
        return false;
    }
    let (platform, arch) = npm_target();
    let libc = if cfg!(target_env = "musl") {
        "-musl"
    } else {
        ""
    };
    let name = format!("{SDK}-{platform}-{arch}{libc}");
    let Some(native) = dependency(root, &sdk, &name) else {
        return false;
    };
    manifest(&native).is_some_and(|data| data["version"] == version)
        && is_executable(
            root,
            &native.with_file_name(format!("claude{}", std::env::consts::EXE_SUFFIX)),
        )
}

pub(super) fn codex_complete(root: &Path, entry: &Path, pinned: bool) -> bool {
    let Some(cli) = dependency(root, entry, "@openai/codex") else {
        return false;
    };
    let Some(data) = manifest(&cli) else {
        return false;
    };
    let Some(version) = data["version"].as_str() else {
        return false;
    };
    if pinned && version != CLI {
        return false;
    }
    let (platform, arch) = npm_target();
    let target = match std::env::consts::OS {
        "macos" => "apple-darwin",
        "windows" => "pc-windows-msvc",
        _ => "unknown-linux-musl",
    };
    let Some(native) = dependency(root, &cli, &format!("@openai/codex-{platform}-{arch}")) else {
        return false;
    };
    let vendor = native
        .with_file_name("vendor")
        .join(format!("{}-{target}", std::env::consts::ARCH));
    let executable = |sub: &str, name: &str| {
        let file = vendor
            .join(sub)
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        is_executable(root, &file)
    };
    if version
        .strip_prefix("0.")
        .and_then(|v| v.split('.').next()?.parse::<u32>().ok())
        .is_some_and(|v| v < 144)
    {
        return executable("bin", "codex") || executable("codex", "codex");
    }
    executable("bin", "codex")
        && (executable("bin", "codex-code-mode-host")
            || executable("codex-resources", "codex-code-mode-host"))
}

fn verify(root: &Path, name: &str, version: &str, node: &Path) -> Result<Value> {
    let package = root.join("node_modules").join(name);
    let file = package.join("package.json");
    if !inside(root, &file) {
        return Err(VERIFY);
    }
    let data = manifest(&file).ok_or(VERIFY)?;
    if data["version"] != version || data["name"] != name {
        return Err(VERIFY);
    }
    let entry = data["bin"]
        .as_str()
        .or_else(|| data["bin"].as_object()?.values().next()?.as_str())
        .ok_or(VERIFY)?;
    if entry.is_empty()
        || entry.contains(['\\', ':'])
        || entry.split('/').any(|s| s == "..")
        || Path::new(entry).is_absolute()
    {
        return Err(VERIFY);
    }
    let bin = package.join(entry);
    if !inside(root, &bin)
        || !inside(&package, &bin)
        || (name == "@agentclientprotocol/codex-acp" && !codex_complete(root, &bin, true))
    {
        return Err(VERIFY);
    }
    if entry.to_ascii_lowercase().ends_with(".exe") {
        Ok(json!({"command":project_path(&bin),"args":[]}))
    } else {
        Ok(json!({"command":project_path(node),"args":[project_path(&bin)]}))
    }
}

fn private(path: &Path) -> Result<()> {
    match crate::create_private_dir(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && release::private_dir(path) => Ok(()),
        _ => Err(INSTALL_FAILED),
    }
}

pub(super) type Verification = tokio::task::JoinHandle<Result<(tempfile::TempDir, Value)>>;

async fn discard(staging: Option<tempfile::TempDir>) {
    if let Some(dir) = staging {
        let _ = spawn_blocking(move || drop(dir)).await;
    }
}

fn revision(runtime: &Path) -> Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    let name = format!("revision-{}", Uuid::new_v4());
    builder.prefix(&name).rand_bytes(0);
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    builder.tempdir_in(runtime).map_err(|_| INSTALL_FAILED)
}

impl Catalog {
    pub(super) fn report(&self, engine: &str, progress: Value) {
        if let Some(op) = self.operations.borrow_mut().get_mut(engine) {
            op.progress["progress"] = progress;
        }
    }

    async fn npm(
        &self,
        engine: &str,
        runtime: &Path,
        spec: &str,
        version: &str,
        track: bool,
        pending: &mut Option<tempfile::TempDir>,
    ) -> Result<Verification> {
        let (name, pin) = spec.rsplit_once('@').ok_or(VERIFY)?;
        if pin != version
            || !name.starts_with('@')
            || name.matches('/').count() != 1
            || name.contains("..")
            || name.contains(['\\', ':'])
        {
            return Err(VERIFY);
        }
        let dirs = discovery::directories().await;
        let path = std::env::join_paths(dirs.iter()).map_err(|_| NPM_ERROR)?;
        let (node, cli) = spawn_blocking(move || {
            let node = discovery::find(&["node"], &dirs)
                .map(|p| p.0)
                .and_then(|p| fs::canonicalize(p).ok())
                .ok_or("ACP_AGENT_INSTALL_FAILED:ACP_NODE_NOT_FOUND")?;
            let npm = discovery::find(&["npm"], &dirs)
                .map(|p| PathBuf::from(p.0))
                .ok_or("ACP_AGENT_INSTALL_FAILED:ACP_NPM_NOT_FOUND")?;
            let cli = if cfg!(windows) {
                npm.with_file_name("node_modules/npm/bin/npm-cli.js")
            } else {
                npm
            };
            Ok::<_, &'static str>((
                node,
                cli.canonicalize()
                    .map_err(|_| "ACP_AGENT_INSTALL_FAILED:ACP_NPM_NOT_FOUND")?,
            ))
        })
        .await
        .map_err(|_| INSTALL_FAILED)??;
        // Windows 的 canonicalize 会加扩展路径前缀，Node 解析此类脚本入口会报 EISDIR。
        let cli = cli.as_path();
        #[cfg(windows)]
        let cli = dunce::simplified(cli);
        let end = Instant::now() + Duration::from_secs(300);
        if track {
            self.report(engine, json!({"stage":"installing"}));
        }
        let local = cfg!(local_codefree) && engine == "acp-codefree-o";
        // 本地归档尚未发布时也要能安装其依赖，沿用应用元数据测速。
        let metadata = if local {
            npm_registry::APP_METADATA.to_owned()
        } else {
            format!("/{}/{version}", name.replace('/', "%2f"))
        };
        let mut registries = npm_registry::REGISTRIES.map(String::from);
        npm_registry::prefer_fastest(&mut registries, &metadata).await;
        for (index, registry) in registries.iter().enumerate() {
            // 每次尝试拥有独立修订目录，失败时先回收进程树再清理，切源不复用部分依赖。
            let staging = pending.insert(revision(runtime)?);
            // 运行时不能指定归档。切源时重新写入同一份内嵌包，禁止回退到线上适配器。
            #[cfg(local_codefree)]
            let spec = if local {
                tokio::fs::write(
                    staging.path().join("agent.tgz"),
                    include_bytes!(concat!(env!("OUT_DIR"), "/codefree-o-acp.tgz")),
                )
                .await
                .map_err(|_| INSTALL_FAILED)?;
                "./agent.tgz"
            } else {
                spec
            };
            let mut cmd = Command::new(&node);
            let observer = staging.path().join("npm-progress.cjs");
            if track {
                tokio::fs::write(&observer, include_bytes!("npm-progress.cjs"))
                    .await
                    .map_err(|_| INSTALL_FAILED)?;
                cmd.arg("--require").arg(&observer).stdout(Stdio::piped());
            } else {
                cmd.stdout(Stdio::null());
            }
            let scope = name.split_once('/').ok_or(VERIFY)?.0;
            // 适配器与原生 CLI 必须一起切源，避免用户的 scope 配置把依赖拉回故障源。
            cmd.arg(cli).arg("install");
            match engine {
                "codex" => {
                    cmd.arg(format!("--@openai:registry={registry}"));
                }
                "claude" => {
                    cmd.arg(format!("--@anthropic-ai:registry={registry}"));
                }
                _ => {}
            }
            cmd.arg(format!("--registry={registry}"))
                .arg(format!("--{scope}:registry={registry}"))
                .args(["--fetch-retries=0", "--fetch-timeout=30000", "--prefix"])
                .arg(staging.path())
                .args([
                    "--no-audit",
                    "--no-fund",
                    "--omit=dev",
                    "--include=optional",
                    "--",
                    spec,
                ])
                .env_remove("CODEXLY_LAN_PASSWORD")
                .env("PATH", &path)
                .current_dir(staging.path())
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if engine == "codex" {
                cmd.arg(format!("@openai/codex@{CLI}"));
            }
            if track {
                self.report(engine, json!({"stage":"installing"}));
            }
            let guard = ProcessGuard::configure(&mut cmd, |_, _| {}).map_err(|_| INSTALL_FAILED)?;
            let mut child = cmd.spawn().map_err(|_| NPM_ERROR)?;
            let guard = guard.attach(&child).map_err(|_| INSTALL_FAILED)?;
            let budget = end.saturating_duration_since(Instant::now()) / (2 - index as u32);
            // 以 npm 退出为准，子孙进程继承管道时不能等到 stdout 关闭。
            let status = timeout(budget, async {
                if let Some(stdout) = child.stdout.take() {
                    tokio::select! {
                        result = child.wait() => return result,
                        () = self.npm_progress(engine,stdout) => {}
                    }
                }
                child.wait().await
            })
            .await;
            drop(guard);
            if !matches!(status,Ok(Ok(s)) if s.success()) {
                let _ = child.kill().await;
                discard(pending.take()).await;
                continue;
            }
            if track {
                self.report(engine, json!({"stage":"verifying"}));
            }
            let (name, version) = (name.to_owned(), version.to_owned());
            let staging = pending.take().ok_or(INSTALL_FAILED)?;
            return Ok(spawn_blocking(move || {
                if track {
                    fs::remove_file(observer).map_err(|_| INSTALL_FAILED)?;
                }
                #[cfg(local_codefree)]
                if local {
                    fs::remove_file(staging.path().join("agent.tgz"))
                        .map_err(|_| INSTALL_FAILED)?;
                }
                let command = verify(staging.path(), &name, &version, &node)?;
                Ok((staging, command))
            }));
        }
        Err(NPM_ERROR)
    }

    async fn download(
        &self,
        engine: &str,
        runtime: &Path,
        entry: &Value,
        track: bool,
        pending: &mut Option<tempfile::TempDir>,
    ) -> Result<Verification> {
        if let Some(spec) = entry["distribution"]["npx"]["package"].as_str() {
            self.npm(
                engine,
                runtime,
                spec,
                entry["version"].as_str().ok_or(VERIFY)?,
                track,
                pending,
            )
            .await
        } else {
            *pending = Some(revision(runtime)?);
            self.binary(engine, entry, pending).await
        }
    }

    pub(super) async fn install(
        &self,
        engine: &str,
        target: PathBuf,
        base: Option<String>,
        mode: Mode<'_>,
        cancel: CancellationToken,
    ) -> Result<()> {
        let entry = metadata(engine).ok_or(INSTALL_FAILED)?;
        let dir = self.dir.clone();
        let runtime = dir.join("runtimes").join(engine);
        let id = engine.to_owned();
        let slot = target.clone();
        let expected = base.clone();
        let automatic = matches!(mode, Mode::Automatic);
        let repair = match &mode {
            Mode::Repair(record) => Some((**record).clone()),
            _ => None,
        };
        let selected = self.selected.get(engine).cloned();
        let root = runtime.clone();
        let original = spawn_blocking(move || {
            let stored = read(&dir, &id).map_err(|_| INSTALL_FAILED)?;
            if automatic && !stored.is_null() {
                return Ok(None);
            }
            if let Some(base) = expected {
                if release::outdated(&stored, &id) != Some(base.clone())
                    || release::ready(&dir, &id, &base)
                {
                    return Ok(None);
                }
            } else if let Some(before) = repair {
                if stored != before {
                    return Err(INSTALL_FAILED);
                }
                let active = release::active(stored.clone(), selected.as_deref());
                if !repair::needed(&root, &active)? {
                    return Ok(None);
                }
            } else if stored["command"].is_string() {
                // 用户登记的外部命令不受修复影响，已完整的托管安装也不重复下载。
                if !stored["managed"].is_object() || release::usable(&root, &stored) {
                    return Ok(None);
                }
            }
            for path in [&dir, &dir.join("runtimes"), &root, &slot] {
                private(path)?;
            }
            Ok::<_, &'static str>(Some(stored))
        })
        .await
        .map_err(|_| INSTALL_FAILED)??;
        let Some(original) = original else {
            return Ok(());
        };
        // 取消会丢弃下载 future。外层持有未交给校验线程的目录，先结束子进程，再清理依赖树。
        let mut pending = None;
        let result = tokio::select! {
            biased;
            _=cancel.cancelled()=>Err(INSTALL_FAILED),
            result=self.download(engine,&runtime,entry,base.is_none(), &mut pending)=>result,
        };
        discard(pending).await;
        // 校验或解包已在阻塞池运行时，必须等它结束再交还安装锁。发布前仍会复核取消状态。
        let (staging, mut record) = result?.await.map_err(|_| VERIFY)??;
        let revision = staging
            .path()
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(INSTALL_FAILED)?;
        record["managed"] = json!({"version":entry["version"],"revision":revision});
        record["engine"] = json!(engine);
        record["name"] = original.get("name").unwrap_or(&entry["name"]).clone();
        record["enabled"] = json!(original["enabled"] == true);
        if automatic || (base.is_none() && original["autoEnablePending"] == true) {
            record["autoEnablePending"] = json!(true);
        }
        if base.is_none() {
            record["env"] = original.get("env").cloned().unwrap_or_else(|| json!({}));
            if engine == codefree::ENGINE
                && repair::native_codefree(&original)
                && !repair::managed(&runtime, &original)
            {
                record["env"]["CODEFREE_O_PATH"] = original["command"].clone();
            }
            if engine == "codex"
                && let Some(args) = original["args"].as_array()
                && let Some(new) = record["args"].as_array_mut()
            {
                new.extend(args.iter().skip(1).cloned());
            }
        }
        if base.is_none() {
            self.report(engine, json!({"stage":"publishing"}));
        }
        let dir = self.dir.clone();
        let id = engine.to_owned();
        let setup = base.is_none()
            && (matches!(mode, Mode::Manual) || self.setup.borrow().get(engine) == Some(&original));
        let record = spawn_blocking(move || {
            // 下载期间允许主登记被停用、移除或重新安装。发布前核对原修订，取消后也不改主记录。
            let current = read(&dir, &id).map_err(|_| INSTALL_FAILED)?;
            if cancel.is_cancelled()
                || (base.is_some() && release::outdated(&current, &id) != base)
                || (base.is_none() && current != original)
            {
                return Err(INSTALL_FAILED);
            }
            if !release::usable(&runtime, &record) {
                return Err(VERIFY);
            }
            records::publish(&target, &id, &record).map_err(|_| INSTALL_FAILED)?;
            let _ = staging.keep();
            Ok(record)
        })
        .await
        .map_err(|_| INSTALL_FAILED)??;
        if let Mode::Repair(stored) = mode {
            *stored = record.clone();
        }
        if setup {
            self.setup.borrow_mut().insert(engine.to_owned(), record);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_requires_pinned_nearest_cli_and_native_helpers() {
        let root = tempfile::tempdir().unwrap();
        let modules = root.path().join("node_modules");
        let adapter = modules.join("@agentclientprotocol/codex-acp");
        let cli = modules.join("@openai/codex");
        let (platform, target) = match std::env::consts::OS {
            "macos" => ("darwin", "apple-darwin"),
            "windows" => ("win32", "pc-windows-msvc"),
            _ => ("linux", "unknown-linux-musl"),
        };
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        let native = modules.join(format!("@openai/codex-{platform}-{arch}"));
        let bin = native.join(format!("vendor/{}-{target}/bin", std::env::consts::ARCH));
        for dir in [&bin, &cli, &adapter] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(cli.join("package.json"), json!({"version":CLI}).to_string()).unwrap();
        fs::write(native.join("package.json"), "{}").unwrap();
        let entry = adapter.join("entry.js");
        fs::write(&entry, "").unwrap();
        for name in ["codex", "codex-code-mode-host"] {
            assert!(!codex_complete(root.path(), &entry, true));
            let exe = bin.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
            fs::write(&exe, "").unwrap();
            #[cfg(unix)]
            fs::set_permissions(exe, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
        }
        assert!(codex_complete(root.path(), &entry, true));
        let nested = adapter.join("node_modules/@openai/codex");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("package.json"), r#"{"version":"0.178.0"}"#).unwrap();
        assert!(!codex_complete(root.path(), &entry, true));
    }
}
