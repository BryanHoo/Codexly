use super::*;
use std::{env, sync::Arc};

#[cfg(unix)]
async fn shell_path(shell: &Path, flags: &str, home: &Path) -> Option<String> {
    use std::{process::Stdio, time::Duration};
    use tokio::{io::AsyncReadExt, process::Command, time::timeout};
    // 登录脚本可能打印提示、等待输入或留下子进程，只接受标记内的 PATH。
    let mut child = Command::new(shell)
        .args([flags, r#"printf '\036%s\037' "$PATH""#])
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let pid = nix::unistd::Pid::from_raw(i32::try_from(child.id()?).ok()?);
    let mut bytes = Vec::new();
    let mut pipe = child.stdout.take()?.take(65537);
    let result = timeout(Duration::from_secs(3), async {
        let size = pipe.read_to_end(&mut bytes).await.ok()?;
        if size > 65536 || !child.wait().await.ok()?.success() {
            return None;
        }
        let start = bytes.iter().rposition(|b| *b == 0x1e)? + 1;
        let end = bytes[start..].iter().position(|b| *b == 0x1f)?;
        String::from_utf8(bytes[start..start + end].to_vec()).ok()
    })
    .await;
    if child.id().is_some() {
        let _ = nix::sys::signal::killpg(pid, nix::sys::signal::Signal::SIGKILL);
        let _ = child.kill().await;
    }
    result.ok().flatten()
}

// 宿主进程的环境不变。并发握手共享一次登录 Shell 探测，用户刷新 Agent
// 列表时重新读取启动脚本。仅缓存搜索目录，命令本身仍在每次发现时核对。
static DIRECTORIES: Mutex<Option<Arc<[PathBuf]>>> = Mutex::const_new(None);

pub(super) async fn directories() -> Arc<[PathBuf]> {
    let mut cache = DIRECTORIES.lock().await;
    if let Some(dirs) = &*cache {
        return dirs.clone();
    }
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default()).collect();
    let home = env::home_dir();
    #[cfg(unix)]
    if let Some(home) = &home {
        let shell = env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| {
                PathBuf::from(if cfg!(target_os = "macos") {
                    "/bin/zsh"
                } else {
                    "/bin/bash"
                })
            });
        for flags in ["-ilc", "-ic"] {
            if flags == "-ic" && !shell.ends_with("bash") {
                break;
            }
            if let Some(paths) = shell_path(&shell, flags, home).await {
                dirs.extend(env::split_paths(&paths));
            }
        }
    }
    for (key, suffix, default) in [
        ("PNPM_HOME", "", None),
        ("VOLTA_HOME", "bin", Some(".volta")),
        ("BUN_INSTALL", "bin", Some(".bun")),
        ("UV_TOOL_BIN_DIR", "", None),
        (
            "NPM_CONFIG_PREFIX",
            if cfg!(windows) { "" } else { "bin" },
            None,
        ),
    ] {
        if let Some(mut path) = env::var_os(key)
            .or_else(|| {
                if key == "NPM_CONFIG_PREFIX" {
                    env::var_os("npm_config_prefix")
                } else {
                    None
                }
            })
            .map(PathBuf::from)
            .or_else(|| Some(home.as_ref()?.join(default?)))
        {
            if !suffix.is_empty() {
                path.push(suffix);
            }
            dirs.push(path);
        }
    }
    if let Some(home) = home {
        #[cfg(unix)]
        {
            dirs.extend([
                home.join(".local/bin"),
                home.join(".npm-global/bin"),
                env::var_os("XDG_DATA_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".local/share"))
                    .join("pnpm"),
            ]);
            #[cfg(target_os = "macos")]
            dirs.extend([
                home.join("Library/pnpm"),
                PathBuf::from("/opt/homebrew/bin"),
            ]);
            #[cfg(target_os = "linux")]
            dirs.push(PathBuf::from("/home/linuxbrew/.linuxbrew/bin"));
            dirs.extend(["/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
        }
        #[cfg(windows)]
        {
            let local = env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData/Local"));
            dirs.extend([
                env::var_os("APPDATA")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join("AppData/Roaming"))
                    .join("npm"),
                local.join("pnpm"),
                local.join("agy/bin"),
            ]);
            if let Some(path) = env::var_os("ProgramFiles") {
                dirs.push(PathBuf::from(path).join("nodejs"));
            }
        }
    }
    let mut seen = BTreeSet::new();
    dirs.retain(|d| d.is_absolute() && seen.insert(d.clone()));
    cache.insert(dirs.into()).clone()
}

pub(super) fn find(names: &[&str], dirs: &[PathBuf]) -> Option<(String, bool)> {
    for name in names {
        for dir in dirs {
            let extensions = if cfg!(windows) {
                &[".exe", ".cmd", ".bat"][..]
            } else {
                &[""][..]
            };
            for ext in extensions {
                let file = format!("{name}{ext}");
                let path = dir.join(&file);
                if !path.is_file() {
                    continue;
                }
                #[cfg(unix)]
                if nix::unistd::access(&path, nix::unistd::AccessFlags::X_OK).is_err() {
                    continue;
                }
                // 原厂 CLI 和 Windows 脚本必须经托管适配器启动，不能直接当作 ACP 进程。
                let adapter = matches!(*name, "codex" | "claude" | "codefree-o")
                    || matches!(*ext, ".cmd" | ".bat");
                let path = dir
                    .canonicalize()
                    .unwrap_or_else(|_| dir.clone())
                    .join(file);
                return Some((codexly_service::local_catalog::project_path(&path), adapter));
            }
        }
    }
    None
}

impl Catalog {
    pub(super) async fn discover(
        &self,
        host: &Host,
        refresh: bool,
        cancel: CancellationToken,
    ) -> Result<()> {
        let mut scan = match self.scan.try_lock() {
            Ok(guard) if !*guard || refresh => guard,
            Ok(_) => return Ok(()),
            Err(_) => {
                let guard = self.scan.lock().await;
                return if !*guard { Err(LIST_FAILED) } else { Ok(()) };
            }
        };
        if refresh {
            DIRECTORIES.lock().await.take();
        }
        self.checked.set(Some(0));
        self.detected.borrow_mut().clear();
        let result = self.scan_path(host, cancel).await;
        self.checked.set(None);
        *scan = result.is_ok();
        result
    }

    async fn scan_path(&self, host: &Host, cancel: CancellationToken) -> Result<()> {
        let dirs = directories().await;
        for (index, (engine, names)) in CURATED.into_iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(LIST_FAILED);
            }
            let dir = self.dir.clone();
            let paths = dirs.clone();
            let found = spawn_blocking(move || {
                let stored = read(&dir, engine)?;
                if stored["removed"] == true
                    || (stored["enabled"] == false && stored["autoEnablePending"] != true)
                {
                    return Ok(None);
                }
                Ok::<_, io::Error>(find(names, &paths).map(|(path, adapter)| {
                    (
                        path,
                        stored.is_null() || (!adapter && legacy_antigravity(&stored)),
                        adapter,
                    )
                }))
            })
            .await
            .map_err(|_| LIST_FAILED)?
            .map_err(|_| LIST_FAILED)?;
            self.checked.set(Some(index + 1));
            let Some((command, register, adapter)) = found else {
                continue;
            };
            self.detected.borrow_mut().insert(engine, Detection::Found);
            if register {
                let change = if adapter {
                    Change::Install(install::Mode::Automatic, cancel.clone())
                } else {
                    let args = if engine == "acp-antigravity-acp" {
                        json!(["acp"])
                    } else {
                        json!([])
                    };
                    let input = json!({
                        "engine":engine,"name":metadata(engine).ok_or(LIST_FAILED)?["name"],
                        "command":command,"args":args,"env":{},"enabled":false,"autoEnablePending":true
                    });
                    Change::Record(records::Change::Discover(input))
                };
                // 自动登记失败只影响当前项，其他已安装的 Agent 仍可使用。
                if self.write(host, engine, change).await.is_err() {
                    if cancel.is_cancelled() {
                        return Err(LIST_FAILED);
                    }
                    self.detected
                        .borrow_mut()
                        .insert(engine, Detection::RegistrationFailed);
                }
            }
            let mut stored = self.stored(engine).await.map_err(|_| LIST_FAILED)?;
            if stored["autoEnablePending"] == true
                && let Ok(launch) = self.launch_record(host, engine, &mut stored, &cancel).await
                && self
                    .connected(host, &launch, &cancel)
                    .await
                    .unwrap_or(false)
            {
                self.write(
                    host,
                    engine,
                    Change::Record(records::Change::EnableDiscovered(stored)),
                )
                .await
                .map_err(|_| LIST_FAILED)?;
            }
            if cancel.is_cancelled() {
                return Err(LIST_FAILED);
            }
        }
        Ok(())
    }
}
