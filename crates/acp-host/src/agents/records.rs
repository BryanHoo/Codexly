pub(super) use codexly_service::acp_records::read_limited;
use codexly_service::{atomic_file, valid_agent_engine};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};
use uuid::Uuid;

pub(super) const LIMIT: usize = 512 * 1024;

pub fn registration(v: &Value, stored: bool) -> bool {
    let text = |s: &str| !s.is_empty() && !s.contains('\0') && s.encode_utf16().count() <= 16384;
    let key = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .enumerate()
                .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit()))
    };
    v["engine"].as_str().is_some_and(valid_agent_engine)
        && v["name"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 128)
        && v["command"]
            .as_str()
            .is_some_and(|s| text(s) && !s.contains(['\r', '\n']))
        && v["args"]
            .as_array()
            .is_some_and(|a| a.len() <= 128 && a.iter().all(|x| x.as_str().is_some_and(text)))
        && v["enabled"].is_boolean()
        && v.as_object().is_some_and(|o| {
            o.iter().all(|(k, x)| match k.as_str() {
                "engine" | "name" | "command" | "args" | "enabled" => true,
                "env" => x.as_object().is_some_and(|env| {
                    env.len() <= 128
                        && env
                            .iter()
                            .all(|(k, v)| key(k) && v.as_str().is_some_and(text))
                }),
                // 兼容旧登记。不再依据历史自动启用标记启动进程或放行停用的 Agent。
                "autoEnablePending" => stored && x == true,
                // 只有安装器和本机发现可以写入待配置状态。旧版停用记录仍按用户明确停用处理。
                "setupPending" => stored && x == true && v["enabled"] == false,
                "completeSetup" => !stored && x == true && v["enabled"] == true,
                "managed" => {
                    stored
                        && x.as_object().is_some_and(|m| m.len() == 2)
                        && x["version"].is_string()
                        && x["revision"]
                            .as_str()
                            .and_then(|r| r.strip_prefix("revision-"))
                            .is_some_and(|r| {
                                r.len() == 36
                                    && r.bytes()
                                        .all(|b| matches!(b,b'0'..=b'9' | b'a'..=b'f' | b'-'))
                            })
                }
                _ => false,
            })
        })
}

// 缺失与损坏必须区分，损坏的配置不能被发现流程静默覆盖。
pub(super) fn read_json(dir: &Path, engine: &str) -> io::Result<Option<Value>> {
    read_limited(dir, engine, LIMIT)
}

pub fn read(dir: &Path, engine: &str) -> io::Result<Value> {
    let Some(v) = read_json(dir, engine)? else {
        return Ok(Value::Null);
    };
    if v["engine"] != engine
        || !(registration(&v, true) || v == json!({"engine":engine,"removed":true}))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(v)
}

pub enum Change {
    Configure(Value, Value),
    Discover(Value),
    Remove,
}

/// 设置快照与首次启用使用同一份登记，保留命令、私有环境和托管版本。
pub(super) fn complete_setup(mut record: Value) -> Value {
    if let Some(fields) = record.as_object_mut() {
        fields.shift_remove("setupPending");
        record["enabled"] = json!(true);
    }
    record
}

pub fn apply(
    dir: &Path,
    engine: &str,
    change: Change,
    curated: bool,
    selected: Option<&super::release::Selection>,
) -> io::Result<()> {
    let original = read(dir, engine)?;
    let installed = original["command"].is_string();

    let record = match change {
        Change::Configure(mut input, expected) => {
            // 跨宿主并发写入时，过期开关不能覆盖刚替换的登记或恢复已移除的命令。
            if original != expected {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if !installed && !curated {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            let current = super::release::active(original.clone(), selected);
            if input.get("env").is_none() && current["env"].is_object() {
                input["env"] = current["env"].clone();
            }
            let same = input["command"] == current["command"] && input["args"] == current["args"];
            if input.get("completeSetup").is_some() {
                // 首次连接的回执可能晚于其他客户端的停用、移除或换命令。只允许完成原登记。
                if original["setupPending"] != true || !same || input["env"] != current["env"] {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                return publish(dir, engine, &complete_setup(original));
            }
            // 仅允许启用已登记且启动参数、私有环境都没变的命令。新登记或改命令仍默认停用。
            input["enabled"] =
                json!(input["enabled"] == true && same && input["env"] == current["env"]);
            if same && original["managed"].is_object() {
                input["command"] = original["command"].clone();
                input["args"] = original["args"].clone();
                input["managed"] = original["managed"].clone();
            }
            input
        }
        Change::Discover(mut input) => {
            // 锁内再检查一次，扫描期间的显式停用和移除优先。
            if !original.is_null() {
                if !super::legacy_antigravity(&original) || original["enabled"] != true {
                    return Ok(());
                }
                input["name"] = original["name"].clone();
                input["enabled"] = original["enabled"].clone();
                if original["env"].is_object() {
                    input["env"] = original["env"].clone();
                }
            } else {
                input["setupPending"] = json!(true);
            }
            input
        }
        Change::Remove => {
            if !installed {
                return Ok(());
            }
            json!({"engine":engine,"removed":true})
        }
    };
    publish(dir, engine, &record)
}

pub(super) fn publish(dir: &Path, engine: &str, record: &Value) -> io::Result<()> {
    let mut retired = None;
    if record["removed"] != true && !registration(record, true) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let bytes = serde_json::to_vec(record)?;
    if bytes.len() > LIMIT {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    let mut temp = atomic_file::create(dir)?;
    temp.write_all(&bytes)?;
    temp.as_file().sync_all()?;
    let runtime = dir.join("runtimes").join(engine);
    if record["removed"] == true {
        // 只退役私有运行时，绝不沿 command 或目录链接清理外部文件。
        for path in [dir.join("runtimes"), runtime.clone()] {
            match fs::symlink_metadata(path) {
                Ok(meta) if meta.is_dir() => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound => break,
                _ => return Err(io::ErrorKind::InvalidInput.into()),
            }
        }
        let trash = runtime.with_extension(format!("removed-{}", Uuid::new_v4()));
        match fs::rename(&runtime, &trash) {
            Ok(()) => retired = Some(trash),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
    }
    if let Err(error) = atomic_file::publish(temp, &dir.join(format!("{engine}.json"))) {
        if let Some(trash) = retired {
            fs::rename(trash, runtime)?;
        }
        return Err(error);
    }
    if let Some(trash) = retired {
        let _ = fs::remove_dir_all(trash);
    }
    Ok(())
}
