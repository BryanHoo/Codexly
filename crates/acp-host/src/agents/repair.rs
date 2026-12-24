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

pub(super) fn needed(runtime: &Path, record: &Value) -> Result<bool> {
    match record["engine"].as_str() {
        Some(codefree::ENGINE) => return Ok(native_codefree(record)),
        Some("codex") => {}
        _ => return Ok(false),
    }
    // 只接管应用目录中官方适配器的入口。外部命令、相对覆盖和仍存在的 CLI 均由用户控制。
    let root = record["managed"]["revision"]
        .as_str()
        .map_or_else(|| runtime.to_owned(), |r| runtime.join(r));
    let Some(entry) = record["args"][0].as_str().map(Path::new) else {
        return Ok(false);
    };
    if !child(
        &root.join("node_modules/@agentclientprotocol/codex-acp"),
        entry,
    ) || std::env::var_os("CODEX_PATH").is_some_and(|s| !s.is_empty())
    {
        return Ok(false);
    }
    if let Some(path) = record["env"]["CODEX_PATH"].as_str()
        && !missing(Path::new(path))?
    {
        return Ok(false);
    }
    Ok(!install::inside(&root, entry) || !install::codex_complete(&root, entry, false))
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
        let key = match engine {
            "codex" => "CODEX_PATH",
            "claude" => "CLAUDE_CODE_EXECUTABLE",
            codefree::ENGINE => "CODEFREE_O_PATH",
            _ => return Ok(release::active(stored.clone(), selected)),
        };
        let prepare = |mut active: Value| {
            let runtime = self.dir.join("runtimes").join(engine);
            spawn_blocking(move || {
                if needed(&runtime, &active)? {
                    return Ok(None);
                }
                // 只在启动副本中忽略失效路径，保留磁盘原值，路径恢复后下次连接自动生效。
                if let Some(path) = active["env"][key].as_str()
                    && managed(&runtime, &active)
                    && missing(Path::new(path))?
                {
                    active["env"].as_object_mut().ok_or(FAILED)?.remove(key);
                }
                Ok::<_, &'static str>(Some(active))
            })
        };
        if let Some(launch) = prepare(release::active(stored.clone(), selected))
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
        prepare(release::active(stored.clone(), selected))
            .await
            .map_err(|_| FAILED)??
            .ok_or(INSTALL_FAILED)
    }
}
