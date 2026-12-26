use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::{Stream, StreamExt};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::encoding::encode_lower_hex;

use super::path_guard::WorkspaceError;

const MAX_TEXT_BYTES: usize = 1024 * 1024;
pub const MAX_ATTACHMENT_REFS: usize = 1500;
const MAX_FILE_BYTES: usize = 512 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 50 * 1024 * 1024;
static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[path = "attachment_chunks.rs"]
mod chunks;
pub use chunks::store_chunk;

#[derive(Debug, Serialize)]
pub struct AttachmentResponse {
    pub attachment: Attachment,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub kind: &'static str,
    pub media_type: String,
    pub name: String,
    pub size: usize,
}

pub async fn store_attachment(
    app_data: &Path,
    project_id: &str,
    kind: &str,
    name: &str,
    bytes: &[u8],
) -> Result<AttachmentResponse, WorkspaceError> {
    store_in(
        &attachment_directory(app_data, project_id),
        project_id,
        kind,
        name,
        bytes,
    )
    .await
}

async fn store_in(
    directory: &Path,
    project_id: &str,
    kind: &str,
    name: &str,
    bytes: &[u8],
) -> Result<AttachmentResponse, WorkspaceError> {
    validate_project_id(project_id)?;
    validate_name(name)?;
    let kind = validate_content(kind, name, bytes)?;
    tokio::fs::create_dir_all(directory).await?;
    let mut hasher = content_hasher(project_id, name);
    hasher.update(bytes);
    let hash = encode_lower_hex(hasher.finalize());
    let extension = safe_extension(name);
    let path = directory.join(format!("{hash}{extension}"));
    persist_bytes(&path, bytes).await?;
    Ok(AttachmentResponse {
        attachment: Attachment {
            id: path.to_string_lossy().into_owned(),
            kind,
            media_type: media_type(name, bytes).to_owned(),
            name: name.to_owned(),
            size: bytes.len(),
        },
    })
}

pub async fn import_attachment(
    app_data: &Path,
    project_id: &str,
    kind: &str,
    source: &str,
) -> Result<AttachmentResponse, WorkspaceError> {
    import_into(
        &attachment_directory(app_data, project_id),
        project_id,
        kind,
        source,
    )
    .await
}

// 桌面仓储按内容复用文件。Web 每次尝试独占目录，只有登记成功才转交给回收器。
pub async fn import_web_attachment(
    app_data: &Path,
    project_id: &str,
    kind: &str,
    source: &str,
) -> Result<(AttachmentResponse, tempfile::TempDir), WorkspaceError> {
    let dir = web_upload_directory(app_data, project_id).await?;
    let item = import_into(dir.path(), project_id, kind, source).await?;
    Ok((item, dir))
}

async fn web_upload_directory(
    app_data: &Path,
    project_id: &str,
) -> Result<tempfile::TempDir, WorkspaceError> {
    validate_project_id(project_id)?;
    let root = attachment_directory(app_data, project_id);
    tokio::fs::create_dir_all(&root).await?;
    Ok(tempfile::Builder::new()
        .prefix("web-upload-")
        .tempdir_in(root)?)
}

/// 网络上传直接写入登记用的独占目录，避免先落到系统临时盘，再整份读回、复制。
pub async fn store_web_attachment<B: AsRef<[u8]>, E>(
    app_data: &Path,
    project_id: &str,
    kind: &str,
    name: &str,
    mut stream: impl Stream<Item = Result<B, E>> + Unpin,
) -> Result<(AttachmentResponse, tempfile::TempDir), WorkspaceError> {
    validate_name(name)?;
    let maximum_bytes = max_content_bytes(kind)?;
    let dir = web_upload_directory(app_data, project_id).await?;
    let path = dir.path().join("body");
    let file = tokio::fs::File::create_new(&path).await?;
    let mut output = tokio::io::BufWriter::with_capacity(64 * 1024, file);
    let mut hash = content_hasher(project_id, name);
    let mut size = 0usize;
    // 分片边界可能落在魔数或多字节字符中。只有受限的文本附件需要校验完整 UTF-8。
    let keep = if kind == "text" { maximum_bytes } else { 16 };
    let mut sample = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| WorkspaceError::InvalidPath)?;
        let bytes = chunk.as_ref();
        if bytes.len() > maximum_bytes - size {
            return Err(WorkspaceError::AttachmentTooLarge { maximum_bytes });
        }
        size += bytes.len();
        sample.extend_from_slice(&bytes[..bytes.len().min(keep - sample.len())]);
        hash.update(bytes);
        output.write_all(bytes).await?;
    }
    let kind = validate_content(kind, name, &sample)?;
    output.flush().await?;
    output.get_ref().sync_data().await?;
    drop(output);
    let target = dir.path().join(format!(
        "{}{}",
        encode_lower_hex(hash.finalize()),
        safe_extension(name)
    ));
    tokio::fs::rename(path, &target).await?;
    let attachment = Attachment {
        id: target.to_string_lossy().into_owned(),
        kind,
        media_type: media_type(name, &sample).to_owned(),
        name: name.to_owned(),
        size,
    };
    Ok((AttachmentResponse { attachment }, dir))
}

async fn import_into(
    directory: &Path,
    project_id: &str,
    kind: &str,
    source: &str,
) -> Result<AttachmentResponse, WorkspaceError> {
    if !Path::new(source).is_absolute() {
        return Err(WorkspaceError::InvalidPath);
    }
    let source = tokio::fs::canonicalize(source).await?;
    let metadata = tokio::fs::metadata(&source).await?;
    if metadata.is_dir() && matches!(kind, "directory" | "auto") {
        validate_project_id(project_id)?;
        let name = name_from_path(&source).unwrap_or("Folder");
        validate_name(name)?;
        source.to_str().ok_or(WorkspaceError::InvalidPath)?;
        let target = crate::local_catalog::project_path(&source);
        // 路径记录独占目录，普通上传无法伪装成已选取的文件夹。
        let directory = directory.join("directory-references");
        tokio::fs::create_dir_all(&directory).await?;
        let mut hasher = content_hasher(project_id, name);
        hasher.update(target.as_bytes());
        let path = directory.join(encode_lower_hex(hasher.finalize()));
        persist_bytes(&path, target.as_bytes()).await?;
        return Ok(AttachmentResponse {
            attachment: Attachment {
                id: path.to_string_lossy().into_owned(),
                kind: "directory",
                media_type: "inode/directory".to_owned(),
                name: name.to_owned(),
                size: target.len(),
            },
        });
    }
    if !metadata.is_file() {
        return Err(WorkspaceError::InvalidPath);
    }
    let size = usize::try_from(metadata.len()).map_err(|_| WorkspaceError::InvalidPath)?;
    let kind = if kind == "auto" {
        if matches!(
            source
                .extension()
                .and_then(|ext| ext.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some("png" | "jpg" | "jpeg" | "gif" | "webp")
        ) {
            "image"
        } else {
            "file"
        }
    } else {
        kind
    };
    let max_bytes = max_content_bytes(kind)?;
    if size > max_bytes {
        return Err(WorkspaceError::AttachmentTooLarge {
            maximum_bytes: max_bytes,
        });
    }
    let name = name_from_path(&source)?;
    if kind == "text" {
        let bytes = tokio::fs::read(&source).await?;
        return store_in(directory, project_id, kind, name, &bytes).await;
    }
    validate_project_id(project_id)?;
    validate_name(name)?;
    let header = read_header(&source).await?;
    let verified_kind = match kind {
        "file" => "file",
        "image" if is_supported_image(name, &header) => "image",
        _ => return Err(WorkspaceError::InvalidPath),
    };
    tokio::fs::create_dir_all(directory).await?;

    // 单遍完成流式哈希和临时文件写入，WebView 与 Rust 堆都不保留完整副本。
    let destination = persist_streamed_file(&source, directory, project_id, name, size).await?;
    Ok(AttachmentResponse {
        attachment: Attachment {
            id: destination.to_string_lossy().into_owned(),
            kind: verified_kind,
            media_type: media_type(name, &header).to_owned(),
            name: name.to_owned(),
            size,
        },
    })
}

pub async fn validate_attachment(
    app_data: &Path,
    project_id: &str,
    attachment_id: &str,
) -> Result<PathBuf, WorkspaceError> {
    validate_project_id(project_id)?;
    let directory = attachment_directory(app_data, project_id);
    let directory = tokio::fs::canonicalize(directory).await?;
    let path = tokio::fs::canonicalize(attachment_id).await?;
    if !path.starts_with(directory) || !tokio::fs::metadata(&path).await?.is_file() {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(path)
}

fn attachment_directory(app_data: &Path, project_id: &str) -> PathBuf {
    app_data.join("attachments").join(project_id)
}

fn validate_project_id(project_id: &str) -> Result<(), WorkspaceError> {
    if project_id.is_empty()
        || !project_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(())
}

fn validate_name(name: &str) -> Result<(), WorkspaceError> {
    if name.is_empty()
        || name.len() > 255
        || name.contains(['/', '\\', '\0', '\r', '\n'])
        || matches!(name, "." | "..")
    {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(())
}

fn validate_content(kind: &str, name: &str, bytes: &[u8]) -> Result<&'static str, WorkspaceError> {
    if bytes.is_empty() {
        return Err(WorkspaceError::InvalidPath);
    }
    match kind {
        "file" => validate_size(bytes.len(), MAX_FILE_BYTES, "file"),
        "text" if std::str::from_utf8(bytes).is_ok() => {
            validate_size(bytes.len(), MAX_TEXT_BYTES, "text")
        }
        "image" if is_supported_image(name, bytes) => {
            validate_size(bytes.len(), MAX_IMAGE_BYTES, "image")
        }
        _ => Err(WorkspaceError::InvalidPath),
    }
}

fn validate_size(
    size: usize,
    maximum_bytes: usize,
    kind: &'static str,
) -> Result<&'static str, WorkspaceError> {
    if size > maximum_bytes {
        return Err(WorkspaceError::AttachmentTooLarge { maximum_bytes });
    }
    Ok(kind)
}

fn name_from_path(path: &Path) -> Result<&str, WorkspaceError> {
    path.file_name()
        .and_then(|value| value.to_str())
        .ok_or(WorkspaceError::InvalidPath)
}

pub fn max_content_bytes(kind: &str) -> Result<usize, WorkspaceError> {
    match kind {
        "file" => Ok(MAX_FILE_BYTES),
        "text" => Ok(MAX_TEXT_BYTES),
        "image" => Ok(MAX_IMAGE_BYTES),
        _ => Err(WorkspaceError::InvalidPath),
    }
}

async fn read_header(source: &Path) -> Result<Vec<u8>, WorkspaceError> {
    let mut header = [0_u8; 16];
    let mut file = tokio::fs::File::open(source).await?;
    let read = file.read(&mut header).await?;
    Ok(header[..read].to_vec())
}

fn safe_extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .filter(|value| value.len() <= 16)
        .map(|value| format!(".{value}"))
        .unwrap_or_default()
}

fn content_hasher(project_id: &str, name: &str) -> Sha256 {
    let mut hasher = Sha256::new();
    hasher.update(project_id.as_bytes());
    hasher.update([0]);
    hasher.update(name.as_bytes());
    hasher.update([0]);
    hasher
}

fn temporary_path(directory: &Path) -> PathBuf {
    let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    directory.join(format!(".upload-{}-{sequence}.tmp", std::process::id()))
}

async fn persist_bytes(destination: &Path, bytes: &[u8]) -> Result<(), WorkspaceError> {
    if tokio::fs::try_exists(destination).await? {
        return Ok(());
    }
    let directory = destination.parent().ok_or(WorkspaceError::InvalidPath)?;
    let temporary = temporary_path(directory);
    let result = async {
        let mut file = tokio::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .await?;
        file.write_all(bytes).await?;
        file.flush().await?;
        file.sync_data().await?;
        drop(file);
        commit_temporary(&temporary, destination).await
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temporary).await;
    }
    result
}

async fn persist_streamed_file(
    source: &Path,
    directory: &Path,
    project_id: &str,
    name: &str,
    expected_size: usize,
) -> Result<PathBuf, WorkspaceError> {
    let temporary = temporary_path(directory);
    let result = async {
        let mut source_file = tokio::fs::File::open(source).await?;
        let mut temporary_file = tokio::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .await?;
        let mut hasher = content_hasher(project_id, name);
        let mut total = 0_usize;
        let mut buffer = vec![0_u8; 64 * 1024];
        loop {
            let read = source_file.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            total = total.checked_add(read).ok_or(WorkspaceError::InvalidPath)?;
            if total > expected_size {
                return Err(WorkspaceError::InvalidPath);
            }
            hasher.update(&buffer[..read]);
            temporary_file.write_all(&buffer[..read]).await?;
        }
        if total != expected_size {
            return Err(WorkspaceError::InvalidPath);
        }
        temporary_file.flush().await?;
        temporary_file.sync_data().await?;
        drop(temporary_file);
        let destination = directory.join(format!(
            "{}{}",
            encode_lower_hex(hasher.finalize()),
            safe_extension(name)
        ));
        commit_temporary(&temporary, &destination).await?;
        Ok(destination)
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temporary).await;
    }
    result
}

async fn commit_temporary(temporary: &Path, destination: &Path) -> Result<(), WorkspaceError> {
    if tokio::fs::try_exists(destination).await? {
        tokio::fs::remove_file(temporary).await?;
        return Ok(());
    }
    match tokio::fs::rename(temporary, destination).await {
        Ok(()) => Ok(()),
        Err(_) if tokio::fs::try_exists(destination).await? => {
            tokio::fs::remove_file(temporary).await?;
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

fn is_supported_image(name: &str, bytes: &[u8]) -> bool {
    match Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("png") => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        Some("jpg" | "jpeg") => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        Some("gif") => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        Some("webp") => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    }
}

pub fn media_type(name: &str, bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png";
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return "image/jpeg";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return "image/webp";
    }
    if bytes.starts_with(b"%PDF-") {
        return "application/pdf";
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") {
        return "audio/wav";
    }
    if bytes.starts_with(b"OggS") {
        return "audio/ogg";
    }
    if bytes.starts_with(b"ID3") || bytes.starts_with(&[0xff, 0xfb]) {
        return "audio/mpeg";
    }

    match Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("doc") => "application/msword",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Some("ppt") => "application/vnd.ms-powerpoint",
        Some("pptx") => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        Some("xls") => "application/vnd.ms-excel",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("csv") => "text/csv",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("ogg") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("webm") => "audio/webm",
        Some("md") => "text/markdown",
        Some("json") => "application/json",
        Some("rs") => "text/x-rust",
        Some("ts" | "tsx") => "text/x-typescript",
        Some("txt") => "text/plain",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, time::SystemTime};

    use super::*;

    #[tokio::test]
    async fn attachment_cache_should_accept_generated_text_and_binary_path_files() {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("codeagent-text-attachments-{unique}"));

        let generated = store_attachment(
            &root,
            "project-a",
            "text",
            "Pasted text.txt",
            "生成的附件".as_bytes(),
        )
        .await
        .expect("generated UTF-8 text should be cached");
        assert_eq!(generated.attachment.kind, "text");

        let binary = store_attachment(&root, "project-a", "file", "document.pdf", b"%PDF-\xff\xfe")
            .await
            .expect("binary files should remain available through a local path");
        assert_eq!(binary.attachment.kind, "file");
        assert_eq!(binary.attachment.media_type, "application/pdf");

        let source = root.join("document.pdf");
        fs::write(&source, b"%PDF-\xff\xfe").unwrap();
        let imported = import_attachment(&root, "project-a", "file", source.to_str().unwrap())
            .await
            .expect("host import should use the same content address");
        assert_eq!(imported.attachment.id, binary.attachment.id);

        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
#[path = "attachment_limit_tests.rs"]
mod attachment_limit_tests;

pub const MAX_FILE_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;
pub const MAX_IMAGE_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_IMAGES: u64 = 50;

/// 内联正文、文件名、附件按 UTF-8 合计。放不下的文本走已授权的普通文件链接，
/// 不提前读入内存，也不占用后续较小文本的额度。
pub struct InlineTextBudget(usize);

impl InlineTextBudget {
    pub fn new(prompt: &str) -> Self {
        Self(MAX_TEXT_BYTES.saturating_sub(prompt.len()))
    }

    pub fn reserve(&mut self, name: &str, size: u64) -> bool {
        let Some(left) = self
            .0
            .checked_sub(name.len())
            .and_then(|n| n.checked_sub(usize::try_from(size).ok()?))
        else {
            return false;
        };
        self.0 = left;
        true
    }

    pub async fn read(
        &mut self,
        path: &Path,
        name: &str,
        size: u64,
    ) -> Result<Option<String>, WorkspaceError> {
        if size == 0 || size > MAX_TEXT_BYTES as u64 {
            return Err(WorkspaceError::InvalidPath);
        }
        if !self.reserve(name, size) {
            return Ok(None);
        }
        let mut text = String::with_capacity(size as usize);
        tokio::fs::File::open(path)
            .await?
            .take(size + 1)
            .read_to_string(&mut text)
            .await?;
        if text.len() as u64 != size {
            return Err(WorkspaceError::InvalidPath);
        }
        Ok(Some(text))
    }
}

#[derive(Default)]
pub struct AttachmentBudget {
    file_bytes: u64,
    image_bytes: u64,
    image_count: u64,
}

impl AttachmentBudget {
    pub fn add(&mut self, kind: &str, size: u64) -> Result<(), WorkspaceError> {
        if kind == "image" {
            self.image_bytes = self
                .image_bytes
                .checked_add(size)
                .ok_or(WorkspaceError::InvalidPath)?;
            self.image_count += 1;
            if self.image_bytes > MAX_IMAGE_TOTAL_BYTES || self.image_count > MAX_IMAGES {
                return Err(WorkspaceError::InvalidPath);
            }
        } else {
            self.file_bytes = self
                .file_bytes
                .checked_add(size)
                .ok_or(WorkspaceError::InvalidPath)?;
            if self.file_bytes > MAX_FILE_TOTAL_BYTES {
                return Err(WorkspaceError::InvalidPath);
            }
        }
        Ok(())
    }
}
