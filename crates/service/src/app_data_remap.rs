use super::{copy_files, publish, temporary};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

fn read(path: &Path) -> io::Result<Option<Value>> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(io::Error::other),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

// 文件队列按任务摘要命名，记录内仍保留原项目 ID。只改写本次复制的队列，
// 不能让旧目录里的同名任务覆盖目标端已编辑的消息。
fn remap_queues(db: &Connection, source: &Path, root: &Path) -> io::Result<()> {
    for dir in ["engines", "engines/acp", "engines/acp/queues"] {
        for parent in [source, root] {
            let path = parent.join(dir);
            if !path.try_exists()? || !fs::symlink_metadata(path)?.is_dir() {
                return Ok(());
            }
        }
    }
    let queues = Path::new("engines/acp/queues");
    let mut mapping = db
        .prepare(
            "SELECT m.new_id FROM legacy.managed_tasks t
             JOIN storage_project_map m ON m.old_id=t.project_id
             WHERE t.id=? AND t.project_id=? AND m.old_id<>m.new_id
               AND NOT EXISTS (
                 SELECT 1 FROM main.managed_tasks a WHERE a.id=t.id AND
                   (a.project_id IS NOT m.new_id OR a.provider<>t.provider
                    OR a.session_id IS NOT t.session_id)
               )",
        )
        .map_err(io::Error::other)?;
    for entry in fs::read_dir(source.join(queues))? {
        let entry = entry?;
        let name = entry.file_name();
        if name.len() != 64 || !entry.file_type()?.is_file() {
            continue;
        }
        let size = entry.metadata()?.len();
        if size > 2 * 1024 * 1024 {
            continue;
        }
        let bytes = fs::read(entry.path())?;
        let Ok(mut records) = serde_json::from_slice::<Vec<Value>>(&bytes) else {
            continue;
        };
        let Some(first) = records.first() else {
            continue;
        };
        let (Some(task), Some(old)) = (first["taskId"].as_str(), first["projectId"].as_str())
        else {
            continue;
        };
        if name != crate::encoding::encode_lower_hex(Sha256::digest(task.as_bytes())).as_str()
            || records
                .iter()
                .any(|r| r["taskId"] != task || r["projectId"] != old)
        {
            continue;
        }
        let Some(new) = mapping
            .query_row([task, old], |r| r.get::<_, String>(0))
            .optional()
            .map_err(io::Error::other)?
        else {
            continue;
        };
        let target = root.join(queues).join(name);
        let meta = fs::symlink_metadata(&target)?;
        if !meta.is_file() || meta.len() != size || fs::read(&target)? != bytes {
            continue;
        }
        for record in &mut records {
            record["projectId"] = Value::String(new.clone());
        }
        crate::atomic_file::write_with(&target, |file| Ok(serde_json::to_writer(file, &records)?))?;
    }
    Ok(())
}

/// 项目按文件夹去重时同步复制 ID 关联的附件、队列与偏好，源文件继续保留作备份。
pub(super) fn remap(db: &Connection, sql: &str, source: &Path, root: &Path) -> io::Result<()> {
    let mut statement = db.prepare(sql).map_err(io::Error::other)?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(io::Error::other)?;
    let preferences_path = root.join("agent-settings.json");
    let mut preferences = read(&preferences_path)?;
    let original = read(&source.join("agent-settings.json"))?;
    let mut changed = false;
    let mut mapped = false;
    for row in rows {
        let (old, new) = row.map_err(io::Error::other)?;
        mapped = true;
        if [&old, &new].iter().any(|id| {
            id.is_empty()
                || id.len() > 256
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        }) {
            return Err(io::Error::other("invalid legacy project identifier"));
        }
        let attachments = source.join("attachments").join(&old);
        if attachments.try_exists()? {
            copy_files(&attachments, &root.join("attachments").join(&new))?;
        }
        let settings = source.join("task-settings").join(&old);
        if settings.try_exists()? {
            let destination = root.join("task-settings").join(&new);
            fs::create_dir_all(&destination)?;
            for entry in fs::read_dir(settings)? {
                let entry = entry?;
                let to = destination.join(entry.file_name());
                if entry.path().extension().is_none_or(|ext| ext != "json")
                    || !entry.file_type()?.is_file()
                    || to.try_exists()?
                {
                    continue;
                }
                let mut value = read(&entry.path())?
                    .ok_or_else(|| io::Error::other("missing legacy task settings"))?;
                if value["projectId"] != old {
                    return Err(io::Error::other("invalid legacy task settings project"));
                }
                value["projectId"] = Value::String(new.clone());
                let temp = temporary(&destination);
                let result =
                    fs::write(&temp, serde_json::to_vec(&value)?).and_then(|_| publish(&temp, &to));
                let _ = fs::remove_file(&temp);
                result?;
            }
        }
        if let (Some(target), Some(original)) = (&mut preferences, &original)
            && let Some(projects) = target["projects"].as_object_mut()
            && let Some(value) = original["projects"].get(&old)
            && !projects.contains_key(&new)
        {
            projects.insert(new, value.clone());
            changed = true;
        }
    }
    if mapped {
        remap_queues(db, source, root)?;
    }
    if changed {
        crate::atomic_file::write_with(&preferences_path, |file| {
            file.write_all(&serde_json::to_vec(&preferences)?)
        })?;
    }
    Ok(())
}
