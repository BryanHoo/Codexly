//! 桌面端与 ACP 宿主共用私有记录的读取边界和会话身份校验。
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read},
    path::Path,
};

pub const INITIALIZATION_LIMIT: usize = 576 * 1024;

pub fn read_limited(dir: &Path, key: &str, limit: usize) -> io::Result<Option<Value>> {
    if Path::new(key).file_name() != Some(key.as_ref()) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    }
    let path = dir.join(format!("{key}.json"));
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Ok(meta) if !meta.is_file() || meta.len() > limit as u64 => {
            return Err(io::ErrorKind::InvalidData.into());
        }
        other => {
            other?;
        }
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

/// 只核对两端共有的身份字段。首次登记中断时，宿主还需要根据阶段恢复会话绑定。
pub async fn initialization(base: &Path, key: &str, task: &Value) -> io::Result<Option<Value>> {
    let dir = base.join("session-initialization");
    let key = key.to_owned();
    let Some(record) =
        tokio::task::spawn_blocking(move || read_limited(&dir, &key, INITIALIZATION_LIMIT))
            .await
            .map_err(io::Error::other)??
    else {
        return Ok(None);
    };
    if record["version"] != 1
        || record["sessionId"]
            .as_str()
            .is_none_or(|s| s.is_empty() || s.len() > 1024)
        || record["taskId"] != task["id"]
        || record["provider"] != task["provider"]
        || record.get("projectId") != task.get("projectId")
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(record))
}

/// 在真实路径已核对后，仅已初始化完成且绑定一致的临时会话能恢复原目录。
pub(crate) async fn confirms_temporary_session(app_data: &Path, task: &Value) -> bool {
    let Some(id) = task["id"].as_str() else {
        return false;
    };
    if task.get("projectId") != Some(&Value::Null) || !task["sessionId"].is_string() {
        return false;
    }
    let key = crate::encoding::encode_lower_hex(Sha256::digest(id.as_bytes()));
    let Ok(Some(record)) = initialization(&app_data.join("engines/acp"), &key, task).await else {
        return false;
    };
    record["phase"] == "done"
        && record["sessionId"] == task["sessionId"]
        && record["cwd"] == task["cwd"]
}
