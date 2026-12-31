use super::*;
use release::{private_dir, stable};

// 各宿主可能绑定了不同版本。只有启动时独占目录的宿主能退役旧安装，
// 所有宿主都在选版前取得共享锁，并一直持有到退出，覆盖安装、修复和暖进程。
pub(crate) fn runtime_lease(dir: &Path) -> Option<fs::File> {
    let root = dir.parent()?;
    if !private_dir(root) {
        return None;
    }
    let path = root.join(".acp-runtimes.lock");
    if fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file()) {
        return None;
    }
    let lock = fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .ok()?;
    if lock.try_lock().is_ok() {
        let mut retired = Vec::new();
        collect(dir, &mut retired);
        lock.unlock().ok()?;
        if !retired.is_empty() {
            // 锁内只做同卷重命名。删除 node_modules 的大量小文件不占用请求线程。
            spawn_blocking(move || {
                for path in retired {
                    if fs::remove_dir_all(path).is_err() {
                        eprintln!("ACP_RUNTIME_CLEANUP_FAILED");
                    }
                }
            });
        }
    }
    lock.lock_shared().ok()?;
    Some(lock)
}

fn collect(dir: &Path, retired: &mut Vec<PathBuf>) -> Option<()> {
    let runtimes = dir.join("runtimes");
    if !private_dir(dir) || !private_dir(&runtimes) {
        return None;
    }
    // 上次在后台删除前被终止时，下次启动继续处理。只识别宿主生成的目录名。
    for entry in fs::read_dir(&runtimes).ok()? {
        let entry = entry.ok()?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|s| uuid_name(s, ".retired-"))
            && entry.file_type().ok()?.is_dir()
        {
            retired.push(entry.path());
        }
    }
    // 自定义智能体也可能复用托管 CLI。登记损坏时无法证明哪些路径可删，整轮跳过。
    let mut registrations = Vec::new();
    let mut protected = BTreeSet::new();
    for var in ["CODEX_PATH", "CODEFREE_O_PATH"] {
        if let Ok(path) = std::env::var(var) {
            protect(&mut protected, &path);
        }
    }
    for entry in fs::read_dir(dir).ok()? {
        let name = entry.ok()?.file_name();
        if let Some(engine) = name
            .to_str()
            .and_then(|s| s.strip_suffix(".json"))
            .filter(|s| codexly_service::valid_agent_engine(s))
        {
            let record = read(dir, engine).ok()?;
            for value in std::iter::once(&record["command"])
                .chain(record["args"].as_array().into_iter().flatten())
                .chain(
                    record["env"]
                        .as_object()
                        .into_iter()
                        .flat_map(|env| env.values()),
                )
            {
                if let Some(s) = value.as_str() {
                    protect(&mut protected, s);
                }
            }
            if let Some(base) = record["managed"]["revision"].as_str() {
                protected.insert(base.to_owned());
                registrations.push(record);
            }
        }
    }
    // 此处的选版仅用于确定回收上限。独占锁切换到共享锁期间可能有其他宿主启动，
    // Catalog 需要在取得共享锁后重新选版，不能沿用回收前的路径。
    let selected = release::select(dir);
    for original in &registrations {
        let engine = original["engine"].as_str()?;
        if metadata(engine).is_none() {
            continue;
        }
        let runtime = runtimes.join(engine);
        let active = release::active(original.clone(), selected.get(engine).map(AsRef::as_ref));
        if release::usable(&runtime, &active) {
            prune(&runtime, &active, original, &protected, retired);
        }
    }
    Some(())
}

fn protect(protected: &mut BTreeSet<String>, path: &str) {
    if !path.contains(['/', '\\']) {
        return;
    }
    let path = path.to_ascii_lowercase().replace('\\', "/");
    for part in path.split('/') {
        if uuid_name(part, "revision-") {
            protected.insert(part.to_owned());
        }
    }
    for (engine, _) in CURATED {
        if path.contains(&format!("{engine}/node_modules")) {
            protected.insert(engine.to_owned());
        }
    }
}

fn uuid_name(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix)
        .is_some_and(|id| Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id))
}

fn prune(
    runtime: &Path,
    active: &Value,
    original: &Value,
    protected: &BTreeSet<String>,
    retired: &mut Vec<PathBuf>,
) -> Option<()> {
    let engine = original["engine"].as_str()?;
    let base = original["managed"]["revision"].as_str()?;
    let prefix = format!("ready-{base}-");
    let current = release::installed(active)?;
    let mut keep = BTreeSet::new();
    keep.insert(active["managed"]["revision"].as_str()?.to_owned());
    let mut candidates = Vec::new();
    let mut stale = Vec::new();
    for entry in fs::read_dir(runtime).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        if name.starts_with("ready-") {
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let record = read(&entry.path(), engine).ok()?;
            if record.is_null() {
                continue;
            }
            let version = record["managed"]["version"].as_str()?;
            let revision = record["managed"]["revision"].as_str()?.to_owned();
            // 只清理同一基础版本下已被取代的就绪记录。保留回退后遇到的新版及尚未生效的预下载。
            if name.strip_prefix(&prefix) == Some(version)
                && stable(version)? < current
                && !protected.contains(&revision)
                && release::usable(runtime, &record)
            {
                stale.push((entry.path(), revision));
            } else {
                keep.insert(revision);
            }
        } else if (uuid_name(&name, "revision-") || name == "node_modules")
            && entry.file_type().ok()?.is_dir()
        {
            candidates.push(name);
        }
    }
    let mut obsolete = BTreeSet::new();
    for (slot, revision) in stale {
        if fs::remove_file(slot.join(format!("{engine}.json"))).is_ok() {
            let _ = fs::remove_dir(slot);
            obsolete.insert(revision);
        } else {
            keep.insert(revision);
        }
    }
    for name in candidates {
        let path = runtime.join(&name);
        let legacy = name == "node_modules";
        if keep.contains(&name) || protected.contains(if legacy { engine } else { &name }) {
            continue;
        }
        // 旧安装可能直接位于运行时根目录，或早于就绪记录。无记录时必须有对应的 npm 安装清单。
        if !obsolete.contains(&name) && !owned_npm(if legacy { runtime } else { &path }, engine) {
            continue;
        }
        let trash = runtime
            .parent()?
            .join(format!(".retired-{}", Uuid::new_v4()));
        if fs::rename(path, &trash).is_ok() {
            retired.push(trash);
        }
    }
    Some(())
}

fn owned_npm(root: &Path, engine: &str) -> bool {
    let Some((package, _)) = metadata(engine)
        .and_then(|v| v["distribution"]["npx"]["package"].as_str())
        .and_then(|s| s.rsplit_once('@'))
    else {
        return false;
    };
    let manifest = root.join("package.json");
    let modules = root.join("node_modules");
    private_dir(&modules)
        && fs::symlink_metadata(&manifest).is_ok_and(|m| m.is_file())
        && install::manifest(&manifest).is_some_and(|v| {
            v.as_object().is_some_and(|obj| obj.len() == 1)
                && v["dependencies"][package].is_string()
                && v["dependencies"].as_object().is_some_and(|deps| {
                    deps.keys().all(|k| {
                        k == package || (engine == "codex" && k == "@agentclientprotocol/codex-acp")
                    })
                })
        })
        && install::inside(&modules, &modules.join(package).join("package.json"))
}
