use super::*;

fn child(root: &Path, path: &Path) -> bool {
    path.is_absolute()
        && path.strip_prefix(root).is_ok_and(|tail| {
            !tail.as_os_str().is_empty()
                && tail
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
        })
}

pub(super) fn native_codefree(record: &Value) -> bool {
    let Some(command) = record["command"].as_str().map(Path::new) else {
        return false;
    };
    command.is_absolute()
        && command
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| {
                name.eq_ignore_ascii_case("codefree-o")
                    || name.eq_ignore_ascii_case("codefree-o.exe")
            })
        && record["args"].as_array().is_some_and(|args| {
            args.is_empty()
                || (args.len() == 1 && matches!(args[0].as_str(), Some("serve" | "acp")))
        })
}

pub(super) fn managed(runtime: &Path, record: &Value) -> bool {
    if record["managed"].is_object() {
        return true;
    }
    if record["engine"] == "codex" {
        return record["args"][0].as_str().is_some_and(|s| {
            child(
                &runtime.join("node_modules/@agentclientprotocol/codex-acp"),
                Path::new(s),
            )
        });
    }
    let entry = if record["engine"] == codefree::ENGINE && native_codefree(record) {
        &record["command"]
    } else {
        &record["args"][0]
    };
    entry.as_str().is_some_and(|s| child(runtime, Path::new(s)))
}

fn missing(path: &Path) -> Result<bool> {
    if !path.is_absolute() {
        return Ok(false);
    }
    match fs::metadata(path) {
        Ok(_) => Ok(false),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(true)
        }
        Err(_) => Err(FAILED),
    }
}

// 只接管本应用托管的官方安装。旧修订可以继续使用随适配器安装的 CLI，不执行旧脚本。
pub(super) fn bundled(runtime: &Path, record: &Value) -> Option<PathBuf> {
    let root = record["managed"]["revision"]
        .as_str()
        .map_or_else(|| runtime.to_owned(), |r| runtime.join(r));
    if !release::private_dir(runtime) || !release::private_dir(&root) {
        return None;
    }
    let direct = record["args"][0] == "app-server";
    let entry = if direct {
        record["command"].as_str()?
    } else {
        record["args"][0].as_str()?
    };
    let path = Path::new(entry);
    if !child(&root, path)
        || (!direct
            && !child(
                &root.join("node_modules/@agentclientprotocol/codex-acp"),
                path,
            ))
    {
        return None;
    }
    install::codex_program(&root, path, !direct).filter(|bin| !direct || bin == path)
}

fn old_adapter(arg: &str) -> bool {
    let file = Path::new(arg).file_stem().and_then(|s| s.to_str());
    file.is_some_and(|s| s.eq_ignore_ascii_case("codex-acp"))
        || arg == "@agentclientprotocol/codex-acp"
        || arg.starts_with("@agentclientprotocol/codex-acp@")
        || Path::new(arg).ends_with("@agentclientprotocol/codex-acp/index.js")
        || Path::new(arg).ends_with("@agentclientprotocol/codex-acp/dist/index.js")
}

fn codex_program(active: &Value, name: &str, paths: &[PathBuf]) -> Result<String> {
    if old_adapter(name) {
        return Err("ACP_COMMAND_NOT_FOUND");
    }
    let program = Path::new(name);
    if program.is_absolute() {
        return Ok(codexly_service::local_catalog::project_path(program));
    }
    // 旧 CODEX_PATH 也可能是命令名。只从绝对 PATH 目录解析，避免随任务的工作目录切换程序。
    if program.file_name().is_none_or(|file| file != name) {
        return Err("ACP_COMMAND_NOT_FOUND");
    }
    let configured = active["env"]["PATH"].as_str().map(|path| {
        std::env::split_paths(path)
            .filter(|p| p.is_absolute())
            .collect::<Vec<_>>()
    });
    #[cfg(windows)]
    let name = name.strip_suffix(".exe").unwrap_or(name);
    discovery::find(&[name], configured.as_deref().unwrap_or(paths))
        .map(|(path, _)| path)
        .ok_or("ACP_COMMAND_NOT_FOUND")
}

// 只改启动副本，保留原登记的开关、环境和私有配置。历史手动登记可能直接运行
// codex-acp、node 脚本或 npx 包，不能将这些入口当官方 CLI 执行或自动下载第三方包。
fn manual_codex(active: &mut Value, paths: &[PathBuf]) -> Result<()> {
    let command = active["command"].as_str().ok_or(FAILED)?;
    let args = active["args"].as_array().ok_or(FAILED)?;
    let legacy = old_adapter(command) || args.iter().filter_map(Value::as_str).any(old_adapter);
    if legacy || command == "codex" {
        active["command"] = json!(codex_program(active, "codex", paths)?);
    }
    if legacy {
        active["args"] = json!(["app-server"]);
        return Ok(());
    }
    let args = active["args"].as_array_mut().ok_or(FAILED)?;
    args.retain(|a| a != "--acp");
    // 所有读写均依赖受宿主管理的 stdin/stdout。不能因旧参数而启动网络监听或连接外部守护进程。
    let mut subcommand = false;
    for (i, arg) in args.iter().enumerate() {
        match arg.as_str().ok_or(FAILED)? {
            "app-server" if !subcommand => subcommand = true,
            "app-server" => return Err(FAILED),
            "--listen" if args.get(i + 1).is_none_or(|v| v != "stdio://") => return Err(FAILED),
            v if v.starts_with("--listen=") && v != "--listen=stdio://" => return Err(FAILED),
            "daemon" | "proxy" if subcommand => return Err(FAILED),
            _ => (),
        }
    }
    if !subcommand {
        args.push(json!("app-server"));
    }
    Ok(())
}

pub(super) fn prepare(
    runtime: &Path,
    mut active: Value,
    paths: &[PathBuf],
) -> Result<Option<Value>> {
    let key = match active["engine"].as_str() {
        Some(codefree::ENGINE) if native_codefree(&active) => return Ok(None),
        Some(codefree::ENGINE) => "CODEFREE_O_PATH",
        Some("codex") => "CODEX_PATH",
        _ => return Ok(Some(active)),
    };
    let owned = managed(runtime, &active);
    // 只在启动副本中忽略失效覆盖，路径恢复后自动生效，不改磁盘凭据和开关。
    if let Some(path) = active["env"][key].as_str()
        && owned
        && missing(Path::new(path))?
    {
        active["env"].as_object_mut().ok_or(FAILED)?.remove(key);
    }
    if active["engine"] == "codex" {
        let program = if let Some(path) = native::variable(&active, key) {
            Some(codex_program(&active, &path, paths)?)
        } else if owned {
            let Some(path) = bundled(runtime, &active) else {
                return Ok(None);
            };
            Some(codexly_service::local_catalog::project_path(&path))
        } else {
            None
        };
        if let Some(program) = program {
            active["command"] = Value::String(program);
            active["args"] = json!(["app-server"]);
        } else {
            manual_codex(&mut active, paths)?;
        }
    }
    Ok(Some(active))
}

pub(super) fn needed(runtime: &Path, record: &Value) -> Result<bool> {
    Ok(prepare(runtime, record.clone(), &[])?.is_none())
}

impl Catalog {
    pub(super) async fn launch_record(
        &self,
        host: &Host,
        engine: &str,
        stored: &mut Value,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let selected = self.selected.get(engine).map(AsRef::as_ref);
        if !matches!(engine, "codex" | codefree::ENGINE) {
            return Ok(release::active(stored.clone(), selected));
        }
        let paths = discovery::directories().await;
        let prepare_launch = |active: Value| {
            let paths = paths.clone();
            let runtime = self.dir.join("runtimes").join(engine);
            spawn_blocking(move || prepare(&runtime, active, &paths))
        };
        if let Some(launch) = prepare_launch(release::active(stored.clone(), selected))
            .await
            .map_err(|_| FAILED)??
        {
            return Ok(launch);
        }
        // 使用锁内实际发布的登记，不能在释放锁后重读并把本次身份操作转给其他命令。
        self.write(
            host,
            engine,
            Change::Install(install::Mode::Repair(stored), cancel.clone()),
        )
        .await?;
        prepare_launch(release::active(stored.clone(), selected))
            .await
            .map_err(|_| FAILED)??
            .ok_or(INSTALL_FAILED)
    }
}
