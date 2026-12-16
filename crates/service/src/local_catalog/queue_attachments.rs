//! 队列批次仅归当前任务所有。宿主持有每任务锁直至此处回收结束，历史附件不参与删除。
use super::*;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, io};
use uuid::Uuid;

fn directory(root: &Path, task: &str) -> io::Result<PathBuf> {
    let mut path = root.to_owned();
    let hash = crate::encoding::encode_lower_hex(Sha256::digest(task.as_bytes()));
    for segment in ["engines", "acp", "queue-attachments", &hash] {
        path.push(segment);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => (),
            Ok(_) => return Err(io::ErrorKind::InvalidInput.into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
    }
    Ok(path)
}

fn cleanup(dir: &Path, records: &[Value]) -> io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let mut retained = HashSet::new();
    for row in records {
        for attachment in row["input"]["attachments"]
            .as_array()
            .ok_or(io::ErrorKind::InvalidData)?
        {
            let id = attachment["id"]
                .as_str()
                .ok_or(io::ErrorKind::InvalidData)?;
            if let Ok(uuid) = Uuid::parse_str(id) {
                retained.insert(uuid);
            } else if let Some(queue) = id.strip_prefix("queue-") {
                let (batch, _) = queue
                    .split_once("-history-")
                    .ok_or(io::ErrorKind::InvalidData)?;
                retained.insert(Uuid::parse_str(batch).map_err(|_| io::ErrorKind::InvalidData)?);
            }
        }
    }
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        if let Some(name) = name.to_str()
            && let Ok(id) = Uuid::parse_str(name)
            && id.to_string() == name
            && !retained.contains(&id)
            && entry.file_type()?.is_dir()
        {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

impl LocalCatalog {
    pub(super) fn queue_attachments(&self, p: &Value) -> Result<Value, CatalogError> {
        let task = string(p, "taskId")?;
        let root = self.path.parent().ok_or(CatalogError::StateUnavailable)?;
        let dir = directory(root, task).map_err(|_| CatalogError::StateUnavailable)?;
        // 先走普通读取的项目归属和旧队列导入检查。磁盘操作不能占用 SQLite 连接。
        let mut list = p.clone();
        list["action"] = json!("list");
        let snapshot = self.with_database(|db| queue::execute(db, &list))?;
        let Some(rows) = snapshot.as_array() else {
            return Ok(snapshot);
        };
        if p["action"] == "legacyAttachments" {
            return Ok(queue_legacy_files::resolve(
                &dir,
                rows,
                &std::env::temp_dir(),
                &self.path,
            ));
        }
        if p["action"] == "allocate" {
            let id = Uuid::new_v4().to_string();
            fs::create_dir_all(&dir)
                .and_then(|_| fs::create_dir(dir.join(&id)))
                .map_err(|_| CatalogError::StateUnavailable)?;
            return Ok(json!(id));
        }
        cleanup(&dir, rows).map_err(|_| CatalogError::StateUnavailable)?;
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cleanup_keeps_references_and_unrelated_files_and_fails_closed() {
        let root = tempfile::tempdir().unwrap();
        let dir = directory(root.path(), "../outside").unwrap();
        let a = Uuid::new_v4().to_string();
        let b = Uuid::new_v4().to_string();
        for name in [&a, &b, "other"] {
            fs::create_dir_all(dir.join(name)).unwrap()
        }
        assert!(cleanup(&dir, &[json!({})]).is_err());
        assert!(dir.join(&b).exists());
        cleanup(&dir,&[json!({"input":{"attachments":[{"id":format!("queue-{a}-history-{}","a".repeat(64))},{"id":"history-old"}]}})]).unwrap();
        assert!(dir.join(a).exists() && dir.join("other").exists());
        assert!(!dir.join(b).exists());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                root.path(),
                dir.parent()
                    .unwrap()
                    .join(crate::encoding::encode_lower_hex(Sha256::digest(b"link"))),
            )
            .unwrap();
            assert!(directory(root.path(), "link").is_err());
        }
    }
}
