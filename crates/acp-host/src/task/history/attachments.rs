use super::*;
use std::io::Write;
use tempfile::{NamedTempFile, TempDir};

const CONTENT: &str = "content-attachments";

fn hash(bytes: &[u8]) -> String {
    encode_lower_hex(Sha256::digest(bytes))
}

fn folder(parent: &Path, name: &str, create: bool) -> Option<PathBuf> {
    let path = parent.join(name);
    if create {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            _ => return None,
        }
    }
    fs::symlink_metadata(&path).ok()?.is_dir().then_some(path)
}

fn write(dir: &Path, name: &str, bytes: &[u8]) -> Option<()> {
    let mut file = NamedTempFile::new_in(dir).ok()?;
    file.write_all(bytes).ok()?;
    file.as_file().sync_all().ok()?;
    file.persist(dir.join(name)).ok()?;
    Some(())
}

// 临时目录只属于本次回放，失败或取消时随暂存历史一起清理。
pub(super) struct Pending {
    task: String,
    root: PathBuf,
    staged: Option<TempDir>,
    cache: Option<PathBuf>,
}

impl Pending {
    pub(super) fn new(root: &Path, task: String) -> Self {
        Self {
            task,
            root: root.to_owned(),
            staged: None,
            cache: None,
        }
    }

    pub(super) fn for_page(root: &Path, task: &str) -> Self {
        Self {
            cache: folder(root, CONTENT, false),
            ..Self::new(root, task.to_owned())
        }
    }

    pub(super) fn text(&mut self, name: String, text: &str) -> Option<Value> {
        self.save(&name, "text", "text/plain", text.as_bytes())
    }

    pub(super) fn save(
        &mut self,
        name: &str,
        kind: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Option<Value> {
        if bytes.is_empty() || bytes.len() > workspace::max_content_bytes(kind).ok()? {
            return None;
        }
        let key = hash(self.task.as_bytes());
        let blob = hash(bytes);
        let identity = json!([self.task, kind, mime, name, bytes.len(), blob]);
        let id = format!("history-{}", hash(&serde_json::to_vec(&identity).ok()?));
        let item = json!({"id":id,"kind":kind,"mediaType":mime,"name":name,"size":bytes.len()});
        // 分页反复读取同一旧消息时，校验引用和实际正文后直接复用，避免重复写盘和同步。
        if let Some(base) = &self.cache
            && let Some(record) = reference(base, &key, &id)
            && record["attachment"] == item
            && record["blobKey"] == blob
            && let Some(blobs) =
                folder(base, "blobs", false).and_then(|dir| folder(&dir, &key, false))
            && verify_existing(bytes, bytes.len(), &blobs.join(&blob)).is_some()
        {
            return Some(item);
        }
        if self.staged.is_none() {
            self.staged = Some(TempDir::new_in(&self.root).ok()?);
        }
        let base = self.staged.as_ref()?.path();
        let blobs = folder(&folder(base, "blobs", true)?, &key, true)?;
        let refs = folder(&folder(base, "references", true)?, &key, true)?;
        // 本次回放独占临时目录，同一正文可能被多条消息引用，只需持久化一次。
        if !blobs.join(&blob).try_exists().ok()? {
            write(&blobs, &blob, bytes)?;
        }
        let reference_id = hash(id.as_bytes());
        if !refs.join(&reference_id).try_exists().ok()? {
            let reference = json!({"attachment":item,"blobKey":blob,"schemaVersion":1});
            write(&refs, &reference_id, &serde_json::to_vec(&reference).ok()?)?;
        }
        Some(item)
    }

    pub(super) fn publish(self, repair: bool) -> Option<Publication> {
        let mut publication = Publication::default();
        let Some(staged) = self.staged else {
            return Some(publication);
        };
        let path = self.root.join(CONTENT);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => {
                let key = hash(self.task.as_bytes());
                // 首次建库中断只复用完整仓储，修复已有历史或淘汰中断时才允许增补。先写正文再写引用。
                for kind in ["blobs", "references"] {
                    let existing = folder(&folder(&path, kind, repair)?, &key, repair)?;
                    let source = staged.path().join(kind).join(&key);
                    for entry in fs::read_dir(source).ok()? {
                        let entry = entry.ok()?;
                        let target = existing.join(entry.file_name());
                        if repair {
                            // 暂存目录与仓储同卷。硬链接原子创建，不覆盖其他宿主已有的文件。
                            match fs::hard_link(entry.path(), &target) {
                                Ok(()) => {
                                    publication.files.push(target);
                                    continue;
                                }
                                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                                _ => return None,
                            }
                        }
                        let staged = File::open(entry.path()).ok()?;
                        let size = usize::try_from(staged.metadata().ok()?.len()).ok()?;
                        verify_existing(staged, size, &target)?;
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                fs::rename(staged.path(), &path).ok()?;
                publication.directory = Some(path);
            }
            _ => return None,
        }
        Some(publication)
    }
}

// 旧文件可能很大，逐块比较，避免同时把两份附件读入内存。
fn verify_existing(mut staged: impl Read, size: usize, target: &Path) -> Option<()> {
    let (mut existing, len) = open(target, size)?;
    if len != size {
        return None;
    }
    let mut a = [0; 32768];
    let mut b = [0; 32768];
    loop {
        let n = staged.read(&mut a).ok()?;
        if n == 0 {
            return (existing.read(&mut b).ok()? == 0).then_some(());
        }
        existing.read_exact(&mut b[..n]).ok()?;
        if a[..n] != b[..n] {
            return None;
        }
    }
}

#[derive(Default)]
pub(super) struct Publication {
    directory: Option<PathBuf>,
    files: Vec<PathBuf>,
}

impl Publication {
    pub(super) fn commit(mut self) {
        self.directory = None;
        self.files.clear();
    }
}

impl Drop for Publication {
    fn drop(&mut self) {
        // 历史头切换前出现冲突、取消或写盘错误，只撤销本次新增的文件。
        for path in self.files.iter().rev() {
            let _ = fs::remove_file(path);
        }
        if let Some(dir) = &self.directory {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

fn open(path: &Path, max: usize) -> Option<(File, usize)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max as u64 {
        return None;
    }

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = options.open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    Some((file, meta.len() as usize))
}

fn read(path: &Path, max: usize) -> Option<Vec<u8>> {
    let (file, len) = open(path, max)?;
    let mut bytes = Vec::with_capacity(len);
    file.take(len as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() == len).then_some(bytes)
}

pub(super) fn audio_type(mime: &str) -> Option<&str> {
    let sub = mime.strip_prefix("audio/")?;
    (sub.len() <= 41
        && sub.as_bytes().first()?.is_ascii_alphanumeric()
        && sub
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-')))
    .then_some(sub)
}

fn reference(base: &Path, key: &str, id: &str) -> Option<Value> {
    let refs = folder(&folder(base, "references", false)?, key, false)?;
    let record: Value =
        serde_json::from_slice(&read(&refs.join(hash(id.as_bytes())), 16384)?).ok()?;
    (record["schemaVersion"] == 1 && record["attachment"]["id"] == id).then_some(record)
}

pub(super) fn continuation(dir: &Path, key: &str, item: &Value, max: usize) -> Option<String> {
    text_body(&folder(dir, CONTENT, false)?, key, item, max)
}

pub(super) fn uploaded_text(dir: &Path, key: &str, item: &Value, max: usize) -> Option<String> {
    let base = folder(dir.parent()?, "task-attachments", false)?;
    // 来源标识仅附在消息上，不属于附件仓储元数据。始终只读当前任务自己的引用。
    let mut stored = item.clone();
    stored
        .as_object_mut()?
        .shift_remove("continuationSourceTaskId");
    text_body(&base, key, &stored, max)
}

fn text_body(base: &Path, key: &str, item: &Value, max: usize) -> Option<String> {
    let id = item["id"].as_str()?;
    let record = reference(base, key, id)?;
    let size = usize::try_from(item["size"].as_u64()?).ok()?;
    if record["attachment"] != *item
        || item["kind"] != "text"
        || item["mediaType"] != "text/plain"
        || size == 0
        || size > max.min(workspace::max_content_bytes("text").ok()?)
    {
        return None;
    }
    let blob = record["blobKey"].as_str().filter(|v| hex(v))?;
    let blobs = folder(&folder(base, "blobs", false)?, key, false)?;
    let bytes = read(&blobs.join(blob), size)?;
    if bytes.len() != size || hash(&bytes) != blob {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn export_cached(dir: &Path, key: &str, id: &str, max: u64) -> Option<Value> {
    // 附件先于历史头发布。无 current 时即使磁盘已有引用也不能对外导出。
    if !fs::symlink_metadata(dir.join("current")).ok()?.is_file() {
        return None;
    }
    let base = folder(dir, CONTENT, false)?;
    let record = reference(&base, key, id)?;
    let item = &record["attachment"];
    let blob = record["blobKey"].as_str().filter(|v| hex(v))?;
    let size = item["size"].as_u64()?;
    let kind = item["kind"].as_str()?;
    let mime = item["mediaType"].as_str()?;
    // 导出扩展名只来自允许的媒体类型，URI 中的文件名不能让系统执行下载内容。
    let extension = match (kind, mime) {
        ("text", "text/plain") => "txt",
        ("image", "image/png") => "png",
        ("image", "image/jpeg") => "jpg",
        ("image", "image/gif") => "gif",
        ("image", "image/webp") => "webp",
        ("file", "application/octet-stream") => "bin",
        ("file", "audio/mpeg") => "mp3",
        ("file", "audio/wav" | "audio/x-wav") => "wav",
        ("file", "audio/ogg") => "ogg",
        ("file", value) if audio_type(value).is_some() => "bin",
        _ => return None,
    };
    if size == 0
        || item["name"].as_str()?.is_empty()
        || size > max
        || size > workspace::max_content_bytes(kind).ok()? as u64
    {
        return None;
    }
    // 授权取决于该任务的引用。导出独立副本，不能把可修改的正文仓储路径交给调用端。
    let blobs = folder(&folder(&base, "blobs", false)?, key, false)?;
    let (file, len) = open(&blobs.join(blob), size as usize)?;
    if len as u64 != size {
        return None;
    }
    let exports = folder(&folder(&base, "exports", true)?, key, true)?;
    let path = exports.join(format!("{}.{extension}", hash(id.as_bytes())));
    // 流式复验，避免为旧缓存中的大文件分配与正文等大的缓冲区。
    let mut source = file.take(size + 1);
    let mut temp = NamedTempFile::new_in(&exports).ok()?;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total = 0;
    let mut header = Vec::with_capacity(12);
    loop {
        let n = source.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        header.extend_from_slice(&buf[..n.min(12 - header.len())]);
        total += n;
        hash.update(&buf[..n]);
        temp.write_all(&buf[..n]).ok()?;
    }
    if total != len
        || encode_lower_hex(hash.finalize()) != blob
        || (kind == "image" && workspace::media_type("", &header) != mime)
    {
        return None;
    }
    temp.persist(&path).ok()?;
    Some(json!({"path":project_path(&path),"mediaType":mime,"attachment":item}))
}

pub(in crate::task) async fn export(
    host: &Host,
    view: &mut views::View,
    scope: &Value,
    params: &Value,
    id: &str,
    cancel: &CancellationToken,
) -> Option<Value> {
    let attachment = params["attachmentId"].as_str()?;
    if !hex(attachment.strip_prefix("history-")?) {
        return None;
    }
    let max = match params.get("maxBytes") {
        Some(n) => n.as_u64().filter(|n| *n <= SAFE)?,
        None => SAFE,
    };
    metadata(host, scope, id, cancel).await?;
    let (key, dir, _) = acquire(host, view, id).await?;
    let attachment = attachment.to_owned();
    tokio::task::spawn_blocking(move || export_cached(&dir, &key, &attachment, max))
        .await
        .ok()?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_media_retry_and_export_rejects_incorrect_image_type() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = vec![1u8; 1024 * 1024 + 1];
        let mut id = String::new();
        for first in [true, false] {
            let mut stage = Pending::new(dir.path(), "test".to_owned());
            let item = stage
                .save("test.png", "image", "image/png", &bytes)
                .unwrap();
            id = item["id"].as_str().unwrap().to_owned();
            let published = stage.publish(false).unwrap();
            assert_eq!(published.directory.is_some(), first);
            published.commit();
        }
        fs::write(dir.path().join("current"), "{}").unwrap();
        assert!(export_cached(dir.path(), &hash(b"test"), &id, bytes.len() as u64).is_none());
    }

    #[test]
    fn history_attachment_repair_rolls_back_only_new_files() {
        let dir = tempfile::tempdir().unwrap();
        let stage = || {
            let mut pending = Pending::new(dir.path(), "t".to_owned());
            pending.text("旧.txt".into(), "旧").unwrap();
            pending
        };
        stage().publish(false).unwrap().commit();
        let base = dir.path().join(CONTENT);
        let key = hash(b"t");
        let blobs = base.join("blobs").join(&key);
        let added = blobs.join(hash("新".as_bytes()));
        let mut pending = stage();
        let file = pending.text("新.txt".into(), "新").unwrap();
        let reference = base
            .join("references")
            .join(key)
            .join(hash(file["id"].as_str().unwrap().as_bytes()));
        let publication = pending.publish(true).unwrap();
        assert!(added.is_file() && reference.is_file());
        drop(publication);
        assert!(!added.exists() && !reference.exists());

        // 正文先落盘，随后发现旧引用冲突，回滚必须保留冲突文件供后续诊断。
        fs::write(&reference, b"conflict").unwrap();
        let mut pending = stage();
        pending.text("新.txt".into(), "新").unwrap();
        assert!(pending.publish(true).is_none());
        assert!(!added.exists());
        assert_eq!(fs::read(reference).unwrap(), b"conflict");
        assert_eq!(
            fs::read_to_string(blobs.join(hash("旧".as_bytes()))).unwrap(),
            "旧"
        );
    }

    #[test]
    fn history_attachment_retry_after_interrupted_publication() {
        let dir = tempfile::tempdir().unwrap();
        let stage = |text: &str| {
            let mut pending = Pending::new(dir.path(), "t".to_owned());
            let item = pending.text("工具输出-1.txt".to_owned(), text).unwrap();
            (pending, item)
        };
        let (first, item) = stage("内容");
        first.publish(false).unwrap().commit();
        let key = hash(b"t");
        let id = item["id"].as_str().unwrap();
        assert!(export_cached(dir.path(), &key, id, 100).is_none());
        let (retry, _) = stage("内容");
        retry.publish(false).unwrap().commit();
        let (changed, _) = stage("变动");
        assert!(changed.publish(false).is_none());
        let body = dir
            .path()
            .join(CONTENT)
            .join("blobs")
            .join(key)
            .join(hash("内容".as_bytes()));
        assert_eq!(fs::read_to_string(body).unwrap(), "内容");
    }
}
