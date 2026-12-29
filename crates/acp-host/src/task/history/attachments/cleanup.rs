use super::*;
use std::{sync::Mutex, time::Duration};

pub(in crate::task::history) const AGE: Duration = Duration::from_secs(24 * 60 * 60);
pub(super) static PUBLISH: Mutex<()> = Mutex::new(());

pub(in crate::task::history) fn prune(history: &Path) {
    if !history.parent().is_some_and(cache::directory) || !cache::directory(history) {
        return;
    }
    // 兼容旧版集中上传仓储和新版每个任务独立的内容仓储。队列、原件和引用都不参与淘汰。
    if let Some(base) = folder(history, "task-attachments", false)
        && let Some(exports) = folder(&base, "exports", false)
    {
        tasks(&exports, |_, key| {
            prune_task(&base, key);
        });
    }
    tasks(history, |dir, key| {
        if let Some(base) = folder(dir, CONTENT, false) {
            prune_task(&base, key);
        }
    });
}

fn tasks(root: &Path, mut visit: impl FnMut(&Path, &str)) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if let Some(key) = entry.file_name().to_str().filter(|s| hex(s))
            && entry.file_type().is_ok_and(|t| t.is_dir())
        {
            visit(&entry.path(), key);
        }
    }
}

fn prune_task(base: &Path, key: &str) -> Option<()> {
    let dir = |name| folder(&folder(base, name, false)?, key, false);
    let exports = dir("exports")?;
    let references = dir("references")?;
    let blobs = dir("blobs")?;
    for entry in fs::read_dir(exports).ok()?.flatten() {
        remove_duplicate(&entry.path(), &references, &blobs);
    }
    Some(())
}

fn remove_duplicate(path: &Path, references: &Path, blobs: &Path) -> Option<()> {
    let stem = path.file_stem()?.to_str().filter(|s| hex(s))?;
    let meta = fs::symlink_metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    if !meta.is_file() || modified.elapsed().ok()? < AGE {
        return None;
    }
    let record = read_reference(&references.join(stem))?;
    let item = &record["attachment"];
    let id = item["id"].as_str()?;
    let blob = record["blobKey"].as_str().filter(|s| hex(s))?;
    let size = usize::try_from(item["size"].as_u64()?).ok()?;
    if !hex(id.strip_prefix("history-")?)
        || hash(id.as_bytes()) != stem
        || size == 0
        || meta.len() != size as u64
        || size > workspace::max_content_bytes(item["kind"].as_str()?).ok()?
    {
        return None;
    }
    // 系统打开过的副本可能被用户编辑。按块比对，原件损坏、缺失或任意一侧有变动都保留副本。
    let source = blobs.join(blob);
    let (mut original, len) = open(&source, size)?;
    let original_modified = original.metadata().ok()?.modified().ok()?;
    let (mut copy, copied) = open(path, size)?;
    if len != size || copied != size {
        return None;
    }
    let mut a = [0; 65536];
    let mut b = [0; 65536];
    let mut digest = Sha256::new();
    for offset in (0..size).step_by(a.len()) {
        let n = a.len().min(size - offset);
        original.read_exact(&mut a[..n]).ok()?;
        copy.read_exact(&mut b[..n]).ok()?;
        if a[..n] != b[..n] {
            return None;
        }
        digest.update(&a[..n]);
    }
    let current_source = fs::symlink_metadata(source).ok()?;
    if !current_source.is_file()
        || current_source.len() != meta.len()
        || current_source.modified().ok()? != original_modified
        || encode_lower_hex(digest.finalize()) != blob
    {
        return None;
    }
    let _guard = PUBLISH.lock().ok()?;
    let current = fs::symlink_metadata(path).ok()?;
    if current.is_file() && current.len() == meta.len() && current.modified().ok()? == modified {
        fs::remove_file(path).ok()?;
    }
    Some(())
}
