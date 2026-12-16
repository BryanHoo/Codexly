//! 旧 Web 只持久化 UUID。严格按当前任务的队列快照查找旧临时正文，不接受客户端提供的路径。
use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use std::{
    fs,
    io::{self, Read},
};
use uuid::Uuid;

fn uuid(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id)
}

fn owned(meta: &fs::Metadata, _db: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != _db.uid() || (meta.is_file() && meta.nlink() != 1) {
            return false;
        }
    }
    meta.is_dir() || meta.is_file()
}

// 同一 UUID 出现多个候选时不能猜测正文。目录和文件都禁止跟随符号链接。
fn candidates(
    dir: &Path,
    db: &fs::Metadata,
    wanted: impl Fn(&str) -> bool,
    found: &mut HashMap<String, Option<PathBuf>>,
) {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if !meta.is_dir() || !owned(&meta, db) {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !wanted(stem)
            || path
                .extension()
                .is_some_and(|ext| !ext.as_encoded_bytes().iter().all(u8::is_ascii_alphanumeric))
        {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && owned(&m, db)) {
            found
                .entry(stem.to_owned())
                .and_modify(|v| *v = None)
                .or_insert(Some(path));
        }
    }
}

fn recover(dir: &Path, id: &str, source: &Path, db: &fs::Metadata) -> io::Result<Value> {
    let batch = dir.join(id);
    fs::create_dir_all(&batch)?;
    let meta = fs::symlink_metadata(&batch)?;
    if !meta.is_dir() || !owned(&meta, db) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let path = batch.join(source.file_name().ok_or(io::ErrorKind::InvalidInput)?);
    let mut file = fs::File::open(source)?;
    let meta = file.metadata()?;
    let size = meta.len();
    let limit = |kind| crate::workspace::max_content_bytes(kind).unwrap_or(0) as u64;
    if !meta.is_file() || !owned(&meta, db) || size == 0 || size > limit("file") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if path != source {
        crate::atomic_file::write_with(&path, |out| {
            if io::copy(&mut file.take(size + 1), out)? != size {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            Ok(())
        })?;
        file = fs::File::open(&path)?;
    }
    // 原始名称和媒体类型只在旧进程内存中。依据文件头识别图片，绝不把文件内容当作目录路径执行。
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let mut name = format!("附件-{id}");
    if !ext.is_empty() {
        name.push('.');
        name.push_str(ext);
    }
    let mut header = [0; 16];
    let n = file.read(&mut header)?;
    let media = crate::workspace::media_type(&name, &header[..n]);
    let kind = if media.starts_with("image/") && size <= limit("image") {
        "image"
    } else if ext == "txt" && size <= limit("text") && fs::read_to_string(&path).is_ok() {
        "text"
    } else {
        "file"
    };
    Ok(
        json!({"path":path,"attachment":{"id":id,"name":name,"kind":kind,"mediaType":media,"size":size}}),
    )
}

pub(super) fn resolve(dir: &Path, rows: &[Value], temp: &Path, db: &Path) -> Value {
    let Ok(db) = fs::metadata(db) else {
        return json!([]);
    };
    let mut wanted = HashMap::new();
    let mut found = HashMap::new();
    for row in rows {
        for item in row["input"]["attachments"].as_array().into_iter().flatten() {
            let Some(id) = item["id"].as_str().filter(|id| uuid(id)) else {
                continue;
            };
            let stem = URL_SAFE_NO_PAD.encode(id);
            wanted.entry(stem).or_insert_with_key(|stem| {
                candidates(&dir.join(id), &db, |key| key == stem, &mut found);
                id
            });
        }
    }
    // 先查任务私有副本，只为尚未恢复的引用扫描一次临时目录。
    let missing = wanted
        .iter()
        .filter(|(key, _)| !found.contains_key(*key))
        .map(|(key, _)| key.as_str())
        .collect::<std::collections::HashSet<_>>();
    if !missing.is_empty()
        && let Ok(entries) = fs::read_dir(temp)
    {
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .and_then(|s| s.strip_prefix("codexly-attachments-"))
                .is_some_and(uuid)
            {
                candidates(&entry.path(), &db, |key| missing.contains(key), &mut found);
            }
        }
    }
    Value::Array(
        found
            .into_iter()
            .filter_map(|(stem, path)| recover(dir, wanted[&stem], &path?, &db).ok())
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ambiguous_or_linked_sources_are_not_imported() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("task");
        let db = root.path().join("db");
        fs::write(&db, b"local").unwrap();
        let id = Uuid::new_v4().to_string();
        let rows = [json!({"input":{"attachments":[{"id":id}]}})];
        let create = || {
            let folder = root
                .path()
                .join(format!("codexly-attachments-{}", Uuid::new_v4()));
            fs::create_dir(&folder).unwrap();
            folder.join(format!("{}.txt", URL_SAFE_NO_PAD.encode(&id)))
        };
        let a = create();
        let b = create();
        fs::write(&a, b"first").unwrap();
        fs::write(&b, b"second").unwrap();
        assert_eq!(resolve(&dir, &rows, root.path(), &db), json!([]));
        #[cfg(unix)]
        {
            fs::remove_file(a).unwrap();
            fs::remove_file(&b).unwrap();
            std::os::unix::fs::symlink(&db, &b).unwrap();
            assert_eq!(resolve(&dir, &rows, root.path(), &db), json!([]));
        }
        assert!(!dir.exists());
    }
}
