use std::{
    collections::HashMap,
    path::Path,
    sync::{LazyLock, Mutex},
    time::Duration,
};

use sha2::{Digest, Sha256};
use tokio::{
    io::AsyncWriteExt,
    sync::{Semaphore, SemaphorePermit, oneshot},
    time::Instant,
};
use uuid::Uuid;

use super::{Attachment, AttachmentResponse, WorkspaceError};

static UPLOAD_SLOTS: Semaphore = Semaphore::const_new(8);

struct Upload {
    _slot: SemaphorePermit<'static>,
    _lifetime: oneshot::Sender<()>,
    expires: Instant,
    file: tokio::fs::File,
    path: tempfile::TempPath,
    hash: Sha256,
    total: usize,
    attachment: Attachment,
    directory: std::path::PathBuf,
}

fn uploads() -> std::sync::MutexGuard<'static, HashMap<Uuid, Option<Upload>>> {
    static UPLOADS: LazyLock<Mutex<HashMap<Uuid, Option<Upload>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    UPLOADS.lock().unwrap_or_else(|e| e.into_inner())
}

// None 表示该 ID 正在写入，仍计入并发上限。请求取消或写入失败时同步释放占位。
struct Reservation(Option<Uuid>);

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some(id) = self.0 {
            uploads().remove(&id);
        }
    }
}

// 分片只携带随机会话 ID，绝不接受客户端指定的写入路径。出错或超时由 TempPath 删除半成品。
pub async fn store_chunk(
    app_data: &Path,
    project_id: &str,
    kind: &str,
    name: &str,
    (id, offset, total): (Uuid, usize, usize),
    bytes: &[u8],
) -> Result<Option<AttachmentResponse>, WorkspaceError> {
    super::validate_project_id(project_id)?;
    super::validate_name(name)?;
    let directory = super::attachment_directory(app_data, project_id);
    let end = offset
        .checked_add(bytes.len())
        .ok_or(WorkspaceError::InvalidPath)?;
    if bytes.is_empty() || bytes.len() > 2 * 1024 * 1024 || end > total {
        return Err(WorkspaceError::InvalidPath);
    }
    let mut reservation = Reservation(None);
    let mut upload = if offset == 0 {
        if kind == "text" || uploads().contains_key(&id) {
            return Err(WorkspaceError::InvalidPath);
        }
        let kind = super::validate_content(kind, name, bytes)?;
        super::validate_size(total, super::max_content_bytes(kind)?, kind)?;
        // 只有首片排队，续片沿用原名额。等待时不持有会话锁，否则满载时无法完成已有上传。
        let slot = UPLOAD_SLOTS
            .acquire()
            .await
            .map_err(std::io::Error::other)?;
        {
            let mut uploads = uploads();
            if uploads.contains_key(&id) {
                return Err(WorkspaceError::InvalidPath);
            }
            uploads.insert(id, None);
        }
        reservation.0 = Some(id);
        let (directory, file, path) = tokio::task::spawn_blocking(move || {
            std::fs::create_dir_all(&directory)?;
            let (file, path) = tempfile::NamedTempFile::new_in(&directory)?.into_parts();
            Ok::<_, std::io::Error>((directory, file, path))
        })
        .await
        .map_err(std::io::Error::other)??;
        let expires = Instant::now() + Duration::from_secs(1800);
        let (lifetime, done) = oneshot::channel();
        if end < total {
            tokio::spawn(async move {
                // 上传完成或失败时发送端随会话销毁，立即撤销超时等待。
                if tokio::time::timeout_at(expires, done).await.is_ok() {
                    return;
                }
                let expired = {
                    let mut uploads = uploads();
                    if uploads
                        .get(&id)
                        .and_then(Option::as_ref)
                        .is_some_and(|u| u.expires == expires)
                    {
                        uploads.remove(&id)
                    } else {
                        None
                    }
                };
                drop(expired);
            });
        }
        Upload {
            _slot: slot,
            _lifetime: lifetime,
            expires,
            file: tokio::fs::File::from_std(file),
            path,
            hash: super::content_hasher(project_id, name),
            total,
            directory,
            attachment: Attachment {
                id: String::new(),
                kind,
                media_type: super::media_type(name, bytes).to_owned(),
                name: name.to_owned(),
                size: 0,
            },
        }
    } else {
        let mut uploads = uploads();
        let slot = uploads.get_mut(&id).ok_or(WorkspaceError::InvalidPath)?;
        let pending = slot.as_ref().ok_or(WorkspaceError::InvalidPath)?;
        if pending.directory != directory
            || pending.attachment.kind != kind
            || pending.attachment.name != name
            || pending.total != total
            || pending.attachment.size != offset
        {
            return Err(WorkspaceError::InvalidPath);
        }
        reservation.0 = Some(id);
        slot.take().ok_or(WorkspaceError::InvalidPath)?
    };
    upload.hash.update(bytes);
    upload.file.write_all(bytes).await?;
    upload.attachment.size = end;
    if end < total {
        let mut uploads = uploads();
        if Instant::now() >= upload.expires {
            return Err(WorkspaceError::InvalidPath);
        }
        uploads.insert(id, Some(upload));
        reservation.0 = None;
        return Ok(None);
    }
    upload.file.flush().await?;
    upload.file.sync_data().await?;
    drop(upload.file);
    let hash = super::encode_lower_hex(upload.hash.finalize());
    let target = upload
        .directory
        .join(format!("{hash}{}", super::safe_extension(name)));
    super::commit_temporary(&upload.path, &target).await?;
    upload.attachment.id = target.to_string_lossy().into_owned();
    Ok(Some(AttachmentResponse {
        attachment: upload.attachment,
    }))
}

#[tokio::test]
async fn busy_uploads_should_wait_without_blocking_remaining_chunks() {
    let root = tempfile::tempdir().unwrap();
    let send = |id, offset| store_chunk(root.path(), "p", "file", "a.dat", (id, offset, 2), b"x");
    let mut ids = Vec::new();
    for _ in 0..8 {
        let id = Uuid::new_v4();
        assert!(send(id, 0).await.unwrap().is_none());
        ids.push(id);
    }
    let next = Uuid::new_v4();
    let start = send(next, 0);
    tokio::pin!(start);
    tokio::select! {
        biased;
        result = &mut start => panic!("应等待可用上传名额，实际返回 {result:?}"),
        _ = std::future::ready(()) => {}
    }
    assert!(send(ids.pop().unwrap(), 1).await.unwrap().is_some());
    assert!(start.await.unwrap().is_none());
    ids.push(next);
    for id in ids {
        let file = send(id, 1).await.unwrap().unwrap().attachment;
        assert_eq!(std::fs::read(file.id).unwrap(), b"xx");
    }
}

#[tokio::test]
async fn chunks_require_owner_and_offset_and_match_single_upload() {
    let root = tempfile::tempdir().unwrap();
    let id = Uuid::new_v4();
    let send = |project, start, data: &'static [u8]| {
        store_chunk(root.path(), project, "file", "a.dat", (id, start, 6), data)
    };
    // 首片在等待磁盘时取消，重试相同 ID 不应被残留占位拦截。
    tokio::select! {
        biased;
        _ = send("p", 0, b"abc") => panic!("首片应等待阻塞线程"),
        _ = std::future::ready(()) => {}
    }
    assert!(send("p", 0, b"abc").await.unwrap().is_none());
    assert!(send("p", 0, b"abc").await.is_err());
    assert!(send("other", 3, b"def").await.is_err());
    assert!(send("p", 2, b"def").await.is_err());
    let file = send("p", 3, b"def").await.unwrap().unwrap().attachment;
    assert_eq!(std::fs::read(&file.id).unwrap(), b"abcdef");
    let single = super::store_attachment(root.path(), "p", "file", "a.dat", b"abcdef")
        .await
        .unwrap();
    assert_eq!(file.id, single.attachment.id);
    assert!(send("p", 3, b"def").await.is_err());
}
