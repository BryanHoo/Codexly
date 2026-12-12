use std::{collections::HashMap, path::Path, sync::LazyLock, time::Duration};

use sha2::{Digest, Sha256};
use tokio::{io::AsyncWriteExt, sync::Mutex};
use uuid::Uuid;

use super::{Attachment, AttachmentResponse, WorkspaceError};

struct Upload {
    file: tokio::fs::File,
    path: tempfile::TempPath,
    hash: Sha256,
    total: usize,
    attachment: Attachment,
    directory: std::path::PathBuf,
}

static UPLOADS: LazyLock<Mutex<HashMap<Uuid, Upload>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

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
    let mut uploads = UPLOADS.lock().await;
    let mut upload = if offset == 0 {
        if uploads.len() >= 8 || uploads.contains_key(&id) || kind == "text" {
            return Err(WorkspaceError::InvalidPath);
        }
        let kind = super::validate_content(kind, name, bytes)?;
        let max = if kind == "file" && super::is_audio_name(name) {
            super::MAX_AUDIO_BYTES
        } else {
            super::max_content_bytes(kind)?
        };
        super::validate_size(total, max, kind)?;
        tokio::fs::create_dir_all(&directory).await?;
        let (file, path) = tempfile::NamedTempFile::new_in(&directory)?.into_parts();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1800)).await;
            UPLOADS.lock().await.remove(&id);
        });
        Upload {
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
        let pending = uploads.get(&id).ok_or(WorkspaceError::InvalidPath)?;
        if pending.directory != directory
            || pending.attachment.kind != kind
            || pending.attachment.name != name
            || pending.total != total
            || pending.attachment.size != offset
        {
            return Err(WorkspaceError::InvalidPath);
        }
        uploads.remove(&id).ok_or(WorkspaceError::InvalidPath)?
    };
    upload.hash.update(bytes);
    upload.file.write_all(bytes).await?;
    upload.attachment.size = end;
    if end < total {
        uploads.insert(id, upload);
        return Ok(None);
    }
    drop(uploads);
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
async fn chunks_require_owner_and_offset_and_match_single_upload() {
    let root = tempfile::tempdir().unwrap();
    let id = Uuid::new_v4();
    let send = |project, start, data: &'static [u8]| {
        store_chunk(root.path(), project, "file", "a.dat", (id, start, 6), data)
    };
    assert!(send("p", 0, b"abc").await.unwrap().is_none());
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
