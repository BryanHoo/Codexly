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

pub(super) fn prepare(runtime: &Path, mut active: Value) -> Result<Option<Value>> {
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
            Some(PathBuf::from(path))
        } else if owned {
            let Some(path) = bundled(runtime, &active) else {
                return Ok(None);
            };
            Some(path)
        } else {
            None
        };
        if let Some(program) = program {
            active["command"] = json!(codexly_service::local_catalog::project_path(&program));
            active["args"] = json!(["app-server"]);
        }
    }
    Ok(Some(active))
}

pub(super) fn needed(runtime: &Path, record: &Value) -> Result<bool> {
    Ok(prepare(runtime, record.clone())?.is_none())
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
        let prepare_launch = |active: Value| {
            let runtime = self.dir.join("runtimes").join(engine);
            spawn_blocking(move || prepare(&runtime, active))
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
