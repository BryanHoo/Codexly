use super::*;
use semver::Version;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) struct Selection {
    base: String,
    record: Value,
}
pub(super) type Selected = HashMap<&'static str, std::sync::Arc<Selection>>;

pub(super) fn slot(dir: &Path, engine: &str, base: &str) -> Result<PathBuf> {
    let version = metadata(engine)
        .and_then(|m| m["version"].as_str())
        .ok_or(INSTALL_FAILED)?;
    Ok(dir
        .join("runtimes")
        .join(engine)
        .join(format!("ready-{base}-{version}")))
}

pub(super) fn active(mut record: Value, selected: Option<&Selection>) -> Value {
    if let Some(s) = selected
        && record["managed"]["revision"] == s.base
    {
        for key in ["command", "args", "managed"] {
            record[key] = s.record[key].clone();
        }
        if let Some(defaults) = s.record["env"].as_object() {
            for (k, v) in defaults {
                if record["env"].get(k).is_none() {
                    record["env"][k] = v.clone();
                }
            }
        }
    }
    record
}

pub(super) fn stable(version: &str) -> Option<Version> {
    Version::parse(version)
        .ok()
        .filter(|v| v.pre.is_empty() && v.build.is_empty())
}

// 旧托管记录的版本号属于适配器，不能当作 CLI 版本展示或参与版本比较。
pub(super) fn legacy_codex(record: &Value) -> bool {
    record["engine"] == "codex" && record["args"][0] != "app-server"
}

pub(super) fn installed(record: &Value) -> Option<Version> {
    let version = stable(record["managed"]["version"].as_str()?)?;
    if legacy_codex(record) {
        Some(Version::new(0, 0, 0))
    } else {
        Some(version)
    }
}

pub(super) fn outdated(record: &Value, engine: &str) -> Option<String> {
    let current = installed(record)?;
    let latest = stable(metadata(engine)?["version"].as_str()?)?;
    if record["enabled"] != true || current >= latest {
        return None;
    }
    Some(record["managed"]["revision"].as_str()?.to_owned())
}

pub(super) fn private_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

pub(super) fn usable(runtime: &Path, record: &Value) -> bool {
    let Some(revision) = record["managed"]["revision"].as_str() else {
        return false;
    };
    let root = runtime.join(revision);
    if !private_dir(runtime) || !private_dir(&root) {
        return false;
    }
    let Some(entry) = record["args"][0]
        .as_str()
        .filter(|s| Path::new(s).is_absolute())
        .or_else(|| record["command"].as_str())
    else {
        return false;
    };
    let path = Path::new(entry);
    if !path.starts_with(&root) || !install::inside(&root, path) {
        return false;
    }
    #[cfg(unix)]
    if record["command"] == entry
        && nix::unistd::access(path, nix::unistd::AccessFlags::X_OK).is_err()
    {
        return false;
    }
    record["engine"] != "codex"
        || install::codex_program(&root, path, false)
            .is_some_and(|program| record["args"][0] != "app-server" || program == path)
}

// 仅在宿主启动时选版。预下载在应用启动之后完成时，宿主重建仍使用原版本。
pub(super) fn select(dir: &Path) -> Selected {
    let start = std::env::var("CODEXLY_APP_STARTED_AT_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .and_then(|v| UNIX_EPOCH.checked_add(std::time::Duration::from_millis(v)))
        .unwrap_or_else(SystemTime::now);
    let mut result = HashMap::new();
    if !private_dir(&dir.join("runtimes")) {
        return result;
    }
    for (engine, _) in CURATED {
        let Ok(original) = read(dir, engine) else {
            continue;
        };
        let Some(base) = outdated(&original, engine) else {
            continue;
        };
        let runtime = dir.join("runtimes").join(engine);
        if !private_dir(&runtime) {
            continue;
        }
        // 2.x 记录只在内存中切到同一修订下已核实的 CLI，停用或回滚仍使用原登记。
        if legacy_codex(&original)
            && let Some(binary) = repair::bundled(&runtime, &original)
            && let Some(entry) = metadata(engine)
        {
            let record = json!({"command":codexly_service::local_catalog::project_path(&binary),"args":["app-server"],
                "managed":{"version":entry["version"],"revision":base}});
            result.insert(engine, std::sync::Arc::new(Selection { base, record }));
            continue;
        }
        let Ok(files) = fs::read_dir(&runtime) else {
            continue;
        };
        let prefix = format!("ready-{base}-");
        let current = installed(&original);
        let latest = metadata(engine)
            .and_then(|m| m["version"].as_str())
            .and_then(stable);
        let best = files
            .flatten()
            .filter_map(|file| {
                let name = file.file_name();
                let suffix = name.to_str()?.strip_prefix(&prefix)?;
                let version = stable(suffix)?;
                if &version <= current.as_ref()?
                    || &version > latest.as_ref()?
                    || !file.file_type().ok()?.is_dir()
                {
                    return None;
                }
                let path = file.path();
                let updated = fs::symlink_metadata(path.join(format!("{engine}.json")))
                    .ok()?
                    .modified()
                    .ok()?;
                if updated >= start {
                    return None;
                }
                let record = read(&path, engine).ok()?;
                (record["managed"]["version"] == suffix
                    && installed(&record).as_ref() == Some(&version)
                    && usable(&runtime, &record))
                .then_some((version, record))
            })
            .max_by(|a, b| a.0.cmp(&b.0));
        if let Some((_, record)) = best {
            result.insert(engine, std::sync::Arc::new(Selection { base, record }));
        }
    }
    result
}

impl Catalog {
    pub async fn prepare(&self, host: &Host) {
        // 预下载串行执行，只锁对应 ready 记录，不能占用主登记锁或阻塞用户停用。
        for (engine, _) in CURATED {
            let dir = self.dir.clone();
            let selected = self.selected.get(engine).cloned();
            let Ok(Some(base)) = spawn_blocking(move || {
                let current = read(&dir, engine).ok()?;
                let base = outdated(&current, engine)?;
                if selected.is_some_and(|s| {
                    s.base == base
                        && metadata(engine)
                            .is_some_and(|m| s.record["managed"]["version"] == m["version"])
                }) || ready(&dir, engine, &base)
                {
                    return None;
                }
                Some(base)
            })
            .await
            else {
                continue;
            };
            if self
                .locked_write(host, engine, Change::Stage(base))
                .await
                .is_err()
            {
                eprintln!("ACP_HOST_AGENT_STAGE_FAILED {engine}");
            }
        }
    }
}

pub(super) fn ready(dir: &Path, engine: &str, base: &str) -> bool {
    let runtime = dir.join("runtimes").join(engine);
    if !private_dir(&dir.join("runtimes")) || !private_dir(&runtime) {
        return false;
    }
    let Ok(path) = slot(dir, engine, base) else {
        return false;
    };
    read(&path, engine).is_ok_and(|r| {
        metadata(engine).is_some_and(|m| r["managed"]["version"] == m["version"])
            && usable(&runtime, &r)
    })
}
