use super::*;
use std::io::Write;
use tempfile::{NamedTempFile, TempDir};

pub(super) mod cleanup;
mod preview;

#[derive(Clone, Default)]
pub(super) struct Export {
    pub max: u64,
    pub thumbnail: bool,
    pub range: Option<String>,
    pub cancel: CancellationToken,
}

const CONTENT: &str = "content-attachments";

// tempfile 在 Windows 直接调用 MoveFileExW。两级摘要会把文件路径推过 MAX_PATH，
// 在创建临时文件前取得带扩展前缀的目录，保证源和目标都能原子重命名。
fn storage_dir(dir: &Path) -> Option<std::borrow::Cow<'_, Path>> {
    #[cfg(windows)]
    if !dir.as_os_str().as_encoded_bytes().starts_with(br"\\?\") {
        return fs::canonicalize(dir).ok().map(std::borrow::Cow::Owned);
    }
    Some(std::borrow::Cow::Borrowed(dir))
}

fn hash(bytes: &[u8]) -> String {
    encode_lower_hex(Sha256::digest(bytes))
}

pub(super) fn identity(
    task: &str,
    kind: &str,
    mime: &str,
    name: &str,
    size: usize,
    blob: &str,
) -> Option<String> {
    let value = json!([task, kind, mime, name, size, blob]);
    Some(format!(
        "history-{}",
        hash(&serde_json::to_vec(&value).ok()?)
    ))
}

pub(super) fn folder(parent: &Path, name: &str, create: bool) -> Option<PathBuf> {
    let path = parent.join(name);
    if create {
        match crate::create_private_dir(&path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            _ => return None,
        }
    }
    fs::symlink_metadata(&path).ok()?.is_dir().then_some(path)
}

pub(super) fn write(dir: &Path, name: &str, bytes: &[u8]) -> Option<()> {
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
        let limit = if kind == "directory" {
            32768
        } else {
            workspace::max_content_bytes(kind).ok()?
        };
        if bytes.is_empty() || bytes.len() > limit {
            return None;
        }
        let blob = hash(bytes);
        let (key, item) = self.metadata(name, kind, mime, bytes.len(), &blob)?;
        let id = item["id"].as_str()?;
        // 分页反复读取同一旧消息时，校验引用和实际正文后直接复用，避免重复写盘和同步。
        if let Some(base) = &self.cache
            && let Some(record) = reference(base, &key, id)
            && record["attachment"] == item
            && record["blobKey"] == blob
            && let Some(blobs) =
                folder(base, "blobs", false).and_then(|dir| folder(&dir, &key, false))
            && verify_existing(bytes, bytes.len(), &blobs.join(&blob)).is_some()
        {
            return Some(item);
        }
        self.stage(&key, &blob, item, |dir| write(dir, &blob, bytes))
    }

    fn metadata(
        &self,
        name: &str,
        kind: &str,
        mime: &str,
        size: usize,
        blob: &str,
    ) -> Option<(String, Value)> {
        let key = hash(self.task.as_bytes());
        let id = identity(&self.task, kind, mime, name, size, blob)?;
        let item = json!({"id":id,"kind":kind,"mediaType":mime,"name":name,"size":size});
        Some((key, item))
    }

    // 大文件只用固定缓冲区。同一次读取同时写入独立历史副本和 Agent 副本，保证两端字节完全一致。
    pub(super) fn file(
        &mut self,
        source: impl Read,
        size: usize,
        name: &str,
        mime: &str,
        target: Option<&Path>,
    ) -> Option<Value> {
        let mut temp = NamedTempFile::new_in(storage_dir(&self.root)?).ok()?;
        // 队列只保存仓储正文，实际出队时才生成 Agent 可读取的独立副本。
        let mut copy = target.map(File::create_new).transpose().ok()?;
        let mut reader = source.take(size as u64 + 1);
        let mut digest = Sha256::new();
        let mut buffer = [0u8; 65536];
        let mut header = Vec::with_capacity(12);
        let mut total = 0;
        loop {
            let n = reader.read(&mut buffer).ok()?;
            if n == 0 {
                break;
            }
            total += n;
            digest.update(&buffer[..n]);
            header.extend_from_slice(&buffer[..n.min(12 - header.len())]);
            temp.write_all(&buffer[..n]).ok()?;
            if let Some(file) = &mut copy {
                file.write_all(&buffer[..n]).ok()?;
            }
        }
        if total != size {
            return None;
        }
        temp.as_file().sync_all().ok()?;
        let blob = encode_lower_hex(digest.finalize());
        // 文件预览使用历史引用的媒体类型。未知类型降为二进制，避免把任意上传内容作为活动文档交给 WebView。
        let stored = if mime == workspace::media_type(name, &header) || audio_type(mime).is_some() {
            mime
        } else {
            "application/octet-stream"
        };
        let (key, item) = self.metadata(name, "file", stored, size, &blob)?;
        if let Some(file) = copy {
            file.sync_all().ok()?;
        }
        self.stage(&key, &blob, item, |dir| {
            temp.persist(dir.join(&blob)).ok()?;
            Some(())
        })
    }

    // 沿用消息中的引用 ID，但只复制来源任务确实持有且摘要匹配的正文。
    pub(super) fn inherit(&mut self, dir: &Path, source: &str, item: &Value) -> Option<()> {
        let mut stored = item.clone();
        stored
            .as_object_mut()?
            .shift_remove("continuationSourceTaskId");
        let id = stored["id"].as_str()?;
        let (base, record) = [(dir, CONTENT), (dir.parent()?, "task-attachments")]
            .into_iter()
            .find_map(|(parent, name)| {
                let base = folder(parent, name, false)?;
                let record = reference(&base, source, id)?;
                (record["attachment"] == stored).then_some((base, record))
            })?;
        let blob = record["blobKey"].as_str().filter(|s| hex(s))?;
        let size = usize::try_from(stored["size"].as_u64()?).ok()?;
        let blobs = folder(&folder(&base, "blobs", false)?, source, false)?;
        let key = hash(self.task.as_bytes());
        self.stage(&key, blob, stored, |target| {
            let (file, len) = open(&blobs.join(blob), size)?;
            if len != size {
                return None;
            }
            let mut reader = file.take(size as u64);
            let mut out = File::create_new(target.join(blob)).ok()?;
            let mut digest = Sha256::new();
            let mut buf = [0; 65536];
            while reader.limit() > 0 {
                let n = reader.read(&mut buf).ok()?;
                if n == 0 {
                    return None;
                }
                digest.update(&buf[..n]);
                out.write_all(&buf[..n]).ok()?;
            }
            if encode_lower_hex(digest.finalize()) != blob {
                return None;
            }
            out.sync_all().ok()
        })?;
        Some(())
    }

    fn stage(
        &mut self,
        key: &str,
        blob: &str,
        item: Value,
        save: impl FnOnce(&Path) -> Option<()>,
    ) -> Option<Value> {
        let id = item["id"].as_str()?;
        if self.staged.is_none() {
            self.staged = Some(TempDir::new_in(storage_dir(&self.root)?).ok()?);
        }
        let base = self.staged.as_ref()?.path();
        let blobs = folder(&folder(base, "blobs", true)?, key, true)?;
        let refs = folder(&folder(base, "references", true)?, key, true)?;
        // 本次回放独占临时目录，同一正文可能被多条消息引用，只需持久化一次。
        if !blobs.join(blob).try_exists().ok()? {
            save(&blobs)?;
        }
        let reference_id = hash(id.as_bytes());
        if !refs.join(&reference_id).try_exists().ok()? {
            let reference = json!({"attachment":item,"blobKey":blob,"schemaVersion":1});
            write(&refs, &reference_id, &serde_json::to_vec(&reference).ok()?)?;
        }
        Some(item)
    }

    // 目录已为本次队列写入独占分配批次，两个子目录就绪后才允许写入队列引用。
    pub(super) fn publish_batch(self) -> Option<()> {
        let staged = self.staged?;
        for kind in ["blobs", "references"] {
            fs::rename(staged.path().join(kind), self.root.join(kind)).ok()?;
        }
        Some(())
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
    // 发送取消和引导拒绝都在宿主线程收尾。等阻塞池撤销文件后，调用方才可交还锁。
    pub(super) async fn rollback(self, retained: Option<TempDir>) {
        if retained.is_some() || self.directory.is_some() || !self.files.is_empty() {
            let _ = tokio::task::spawn_blocking(move || drop((self, retained))).await;
        }
    }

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

pub(super) fn open(path: &Path, max: usize) -> Option<(File, usize)> {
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

pub(super) fn read(path: &Path, max: usize) -> Option<Vec<u8>> {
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

pub(super) fn reference(base: &Path, key: &str, id: &str) -> Option<Value> {
    let refs = folder(&folder(base, "references", false)?, key, false)?;
    let record = read_reference(&refs.join(hash(id.as_bytes())))?;
    (record["attachment"]["id"] == id).then_some(record)
}

fn read_reference(path: &Path) -> Option<Value> {
    let record: Value = serde_json::from_slice(&read(path, 16384)?).ok()?;
    (record["schemaVersion"] == 1).then_some(record)
}

pub(super) fn continuation(dir: &Path, key: &str, item: &Value, max: usize) -> Option<String> {
    text_body(&folder(dir, CONTENT, false)?, key, item, max)
}

pub(super) fn uploaded_text(dir: &Path, key: &str, item: &Value, max: usize) -> Option<String> {
    // 来源标识仅附在消息上，不属于附件仓储元数据。始终只读当前任务自己的引用。
    let mut stored = item.clone();
    stored
        .as_object_mut()?
        .shift_remove("continuationSourceTaskId");
    // Rust 发送的附件与回放正文共用任务仓储，旧宿主的上传附件仍使用独立目录。
    if let Some(text) = continuation(dir, key, &stored, max) {
        return Some(text);
    }
    text_body(
        &folder(dir.parent()?, "task-attachments", false)?,
        key,
        &stored,
        max,
    )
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
    utf8_body(base, key, &record, size)
}

pub(super) fn utf8_body(base: &Path, key: &str, record: &Value, size: usize) -> Option<String> {
    let blob = record["blobKey"].as_str().filter(|v| hex(v))?;
    let blobs = folder(&folder(base, "blobs", false)?, key, false)?;
    let bytes = read(&blobs.join(blob), size)?;
    if bytes.len() != size || hash(&bytes) != blob {
        return None;
    }
    String::from_utf8(bytes).ok()
}

// 不只检查引用文件名。目录授权、正文摘要与任务必须共同匹配原始附件 ID。
pub(super) fn verified(base: &Path, key: &str, task: &str, stored: &str) -> Option<Value> {
    let record = reference(base, key, stored)?;
    let item = &record["attachment"];
    let size = usize::try_from(item["size"].as_u64()?).ok()?;
    let expected = identity(
        task,
        item["kind"].as_str()?,
        item["mediaType"].as_str()?,
        item["name"].as_str()?,
        size,
        record["blobKey"].as_str()?,
    )?;
    (size > 0 && expected == stored).then_some(record)
}

fn export_cached(dir: &Path, key: &str, id: &str, request: &Export) -> Option<Value> {
    // 附件先于历史头发布。无 current 时即使磁盘已有引用也不能对外导出。
    if !fs::symlink_metadata(dir.join("current")).ok()?.is_file() {
        return None;
    }
    let base = folder(dir, CONTENT, false)?;
    export_from(&base, key, &reference(&base, key, id)?, request)
}

pub(super) fn export_from(
    base: &Path,
    key: &str,
    record: &Value,
    request: &Export,
) -> Option<Value> {
    let id = record["attachment"]["id"].as_str()?;
    let item = &record["attachment"];
    let blob = record["blobKey"].as_str().filter(|v| hex(v))?;
    let size = item["size"].as_u64()?;
    let kind = item["kind"].as_str()?;
    let mime = item["mediaType"].as_str()?;
    // 导出扩展名只来自允许的媒体类型，URI 中的文件名不能让系统执行下载内容。
    let extension = match (kind, mime) {
        ("text", "text/plain") | ("file", "text/plain") => "txt",
        ("image", "image/png") => "png",
        ("image", "image/jpeg") => "jpg",
        ("image", "image/gif") => "gif",
        ("image", "image/webp") => "webp",
        ("file", "application/octet-stream") => "bin",
        ("file", "application/pdf") => "pdf",
        ("file", "audio/mpeg") => "mp3",
        ("file", "audio/wav" | "audio/x-wav") => "wav",
        ("file", "audio/ogg") => "ogg",
        ("file", value)
            if audio_type(value).is_some()
                || value == workspace::media_type(item["name"].as_str()?, &[])
                || matches!(
                    value,
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                ) =>
        {
            "bin"
        }
        _ => return None,
    };
    if size == 0
        || item["name"].as_str()?.is_empty()
        || size > request.max
        || request.cancel.is_cancelled()
        || size > workspace::max_content_bytes(kind).ok()? as u64
    {
        return None;
    }
    // 授权取决于该任务的引用。导出独立副本，不能把可修改的正文仓储路径交给调用端。
    let blobs = folder(&folder(base, "blobs", false)?, key, false)?;
    let (file, len) = open(&blobs.join(blob), size as usize)?;
    if len as u64 != size {
        return None;
    }
    let thumbnail = request.thumbnail && kind == "image";
    let valid_header = |header: &[u8]| {
        !(kind == "image" || mime.starts_with("image/") || mime == "application/pdf")
            || workspace::media_type("", header) == mime
    };
    if !thumbnail
        && let Some(bounds) = request
            .range
            .as_deref()
            .and_then(|r| workspace::attachment_range(r, size))
    {
        let part = preview::range(file, blob, len, bounds, &request.cancel, valid_header)?;
        return Some(json!({"attachment": item, "range": part}));
    }
    let exports = folder(&folder(base, "exports", true)?, key, true)?;
    let extension = if thumbnail { "thumb.webp" } else { extension };
    let exports = storage_dir(&exports)?;
    let path = exports.join(format!("{}.{extension}", hash(id.as_bytes())));
    // 流式复验，避免为旧缓存中的大文件分配与正文等大的缓冲区。
    let mut source = file.take(size + 1);
    let mut temp = if thumbnail {
        None
    } else {
        Some(NamedTempFile::new_in(&exports).ok()?)
    };
    let mut hash = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total = 0;
    let mut header = Vec::with_capacity(12);
    loop {
        if request.cancel.is_cancelled() {
            return None;
        }
        let n = source.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        header.extend_from_slice(&buf[..n.min(12 - header.len())]);
        total += n;
        hash.update(&buf[..n]);
        if let Some(temp) = &mut temp {
            temp.write_all(&buf[..n]).ok()?;
        }
    }
    if total != len
        || encode_lower_hex(hash.finalize()) != blob
        || !valid_header(&header)
        || request.cancel.is_cancelled()
    {
        return None;
    }
    if thumbnail {
        let size = preview::thumbnail(source.into_inner(), &path, blob, &request.cancel)?;
        let mut preview = item.clone();
        preview["mediaType"] = json!("image/webp");
        preview["size"] = json!(size);
        return Some(
            json!({"path":project_path(&path),"mediaType":"image/webp","attachment":preview}),
        );
    }
    // 回收线程在同一把锁内复查时间并删除，不能误删刚交给预览或系统打开的新副本。
    let _guard = cleanup::PUBLISH.lock().ok()?;
    temp?.persist(&path).ok()?;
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
    let thumbnail = params["thumbnail"] == true;

    let max = match params.get("maxBytes") {
        Some(n) => n.as_u64().filter(|n| *n <= SAFE)?,
        None => SAFE,
    };
    let request = Export {
        max,
        thumbnail,
        range: params["range"].as_str().map(str::to_owned),
        cancel: cancel.clone(),
    };
    if attachment.starts_with("queue-") || queue::legacy(attachment) {
        return queue::media::export(host, scope, id, attachment, request, cancel).await;
    }
    if !hex(attachment.strip_prefix("history-")?) {
        return None;
    }
    // 旧版原始上传独立于可淘汰的历史代际。只按当前任务的引用导出，不依赖历史头。
    let history = host.agents.history_dir()?;
    let task = id.to_owned();
    let name = attachment.to_owned();
    let upload = request.clone();
    let original = tokio::task::spawn_blocking(move || {
        let base = folder(
            &folder(history.parent()?, "history", false)?,
            "task-attachments",
            false,
        )?;
        let key = hash(task.as_bytes());
        let record = verified(&base, &key, &task, &name)?;
        export_from(&base, &key, &record, &upload)
    })
    .await
    .ok()?;
    if original.is_some() || cancel.is_cancelled() {
        return original;
    }
    let (key, dir, _) = acquire(host, view, id).await?;
    let attachment = attachment.to_owned();
    tokio::task::spawn_blocking(move || export_cached(&dir, &key, &attachment, &request))
        .await
        .ok()?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn long_queue_path_preserves_attachment_across_publish_and_export() {
        let temp = tempfile::tempdir().unwrap();
        let key = hash(b"task");
        let dir = temp
            .path()
            .join("中文 工作区".repeat(12))
            .join("engines/acp/queue-attachments")
            .join(&key)
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        let mut pending = Pending::new(&dir, "task".into());
        let item = pending
            .file(&b"proof"[..], 5, "proof.txt", "text/plain", None)
            .unwrap();
        pending.publish_batch().unwrap();
        let record = verified(&dir, &key, "task", item["id"].as_str().unwrap()).unwrap();
        let result = export_from(
            &dir,
            &key,
            &record,
            &Export {
                max: SAFE,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            fs::read(result["path"].as_str().unwrap()).unwrap(),
            b"proof"
        );
    }

    #[test]
    fn history_thumbnail_checks_task_and_preserves_original() {
        let dir = tempfile::tempdir().unwrap();
        let mut stage = Pending::new(dir.path(), "t".into());
        let mut png = io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(960, 240)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let bytes = png.into_inner();
        let item = stage.save("s.png", "image", "image/png", &bytes).unwrap();
        stage.publish(false).unwrap().commit();
        fs::write(dir.path().join("current"), "{}").unwrap();
        let export = |task: &[u8], thumb| {
            export_cached(
                dir.path(),
                &hash(task),
                item["id"].as_str().unwrap(),
                &Export {
                    max: SAFE,
                    thumbnail: thumb,
                    ..Default::default()
                },
            )
        };
        assert!(export(b"other", true).is_none());
        let full = export(b"t", false).unwrap();
        let preview = export(b"t", true).unwrap();
        assert_eq!(preview["attachment"]["mediaType"], "image/webp");
        let data = fs::read(preview["path"].as_str().unwrap()).unwrap();
        assert_eq!(preview["attachment"]["size"], data.len());
        let path = Path::new(preview["path"].as_str().unwrap());
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000))
            .unwrap();
        let original = fs::metadata(path).unwrap().modified().unwrap();
        assert_eq!(export(b"t", true).unwrap(), preview);
        assert_eq!(fs::metadata(path).unwrap().modified().unwrap(), original);
        fs::write(path, vec![0; data.len()]).unwrap();
        assert_eq!(export(b"t", true).unwrap(), preview);
        assert_eq!(fs::read(path).unwrap(), data);
        let image = image::load_from_memory(&data).unwrap();
        assert_eq!((image.width(), image.height()), (480, 120));
        assert_eq!(fs::read(full["path"].as_str().unwrap()).unwrap(), bytes);
        let blob = dir
            .path()
            .join(CONTENT)
            .join("blobs")
            .join(hash(b"t"))
            .join(hash(&bytes));
        fs::write(blob, vec![0; bytes.len()]).unwrap();
        assert!(export(b"t", true).is_none());
    }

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
        assert!(
            export_cached(
                dir.path(),
                &hash(b"test"),
                &id,
                &Export {
                    max: bytes.len() as u64,
                    ..Default::default()
                }
            )
            .is_none()
        );
    }

    #[tokio::test]
    async fn history_attachment_repair_rolls_back_only_new_files() {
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
        let retained = TempDir::new_in(dir.path()).unwrap();
        let copy = retained.path().join("copy");
        fs::write(&copy, b"test").unwrap();
        publication.rollback(Some(retained)).await;
        assert!(!copy.exists());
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
        assert!(
            export_cached(
                dir.path(),
                &key,
                id,
                &Export {
                    max: 100,
                    ..Default::default()
                }
            )
            .is_none()
        );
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
