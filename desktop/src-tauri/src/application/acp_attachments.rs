use serde_json::{Value, json};
use std::path::Path;
use tauri::{AppHandle, http};
use tokio::io::AsyncReadExt;

use super::error::AppError;

// URI 响应必须整块交给 WebView，预览预算独立于附件上传和系统打开。
const MAX_PREVIEW_BYTES: u64 = 16 * 1024 * 1024;

fn selectors(uri: &http::Uri) -> Option<(String, String, String)> {
    let url = tauri::Url::parse(&format!("http://localhost/?{}", uri.query()?)).ok()?;
    let field = |name| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
            .filter(|value| !value.is_empty() && value.len() <= 256)
    };
    Some((
        field("projectId")?,
        field("taskId")?,
        field("attachmentId")?,
    ))
}

fn allowed_origin<'a>(
    headers: &'a http::HeaderMap,
    app_origin: &str,
) -> Option<Option<&'a http::HeaderValue>> {
    match headers.get(http::header::ORIGIN) {
        None => Some(None),
        Some(origin) if origin == app_origin => Some(Some(origin)),
        Some(_) => None,
    }
}

async fn read_exported(
    directory: &Path,
    attachment_id: &str,
    exported: &Value,
) -> Result<(Vec<u8>, http::HeaderValue), AppError> {
    let invalid = || AppError::FilesystemRequestFailed;
    let item = &exported["attachment"];
    let path = Path::new(exported["path"].as_str().ok_or_else(invalid)?);
    let size = item["size"].as_u64().ok_or_else(invalid)?;
    if item["id"] != attachment_id || !path.is_absolute() || size > MAX_PREVIEW_BYTES {
        return Err(invalid());
    }
    let root = tokio::fs::canonicalize(directory)
        .await
        .map_err(|_| invalid())?;
    let parent = tokio::fs::canonicalize(path.parent().ok_or_else(invalid)?)
        .await
        .map_err(|_| invalid())?;
    if !parent.starts_with(&root) {
        return Err(invalid());
    }
    let path = parent.join(path.file_name().ok_or_else(invalid)?);
    let metadata = tokio::fs::symlink_metadata(&path)
        .await
        .map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() != size {
        return Err(invalid());
    }

    let mut options = tokio::fs::OpenOptions::new();
    options.read(true);
    // 打开时禁止跟随末级链接，Unix 同时避免文件被换成 FIFO 后卡住。
    #[cfg(unix)]
    options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
    #[cfg(windows)]
    options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    let file = options.open(&path).await.map_err(|_| invalid())?;
    let metadata = file.metadata().await.map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() != size {
        return Err(invalid());
    }
    let mut bytes = Vec::with_capacity(size as usize + 1);
    file.take(size + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| invalid())?;
    if bytes.len() as u64 != size {
        return Err(invalid());
    }
    let media_type = item["mediaType"]
        .as_str()
        .and_then(|value| http::HeaderValue::from_str(value).ok())
        .unwrap_or_else(|| http::HeaderValue::from_static("application/octet-stream"));
    Ok((bytes, media_type))
}

pub async fn respond(
    app: &AppHandle,
    main_webview: bool,
    request: http::Request<Vec<u8>>,
) -> http::Response<Vec<u8>> {
    let mut app_origin = if cfg!(windows) {
        "http://tauri.localhost".to_owned()
    } else {
        "tauri://localhost".to_owned()
    };
    if tauri::is_dev()
        && let Some(url) = &app.config().build.dev_url
    {
        app_origin = url.origin().ascii_serialization();
    }
    let origin = allowed_origin(request.headers(), &app_origin);
    let result = async {
        // img 等标签可能省略 Origin。只在主 WebView 为这些请求提供附件。
        if !main_webview
            || origin.is_none()
            || request.method() != http::Method::GET
            || request.uri().path() != "/read"
        {
            return Err(AppError::FilesystemRequestFailed);
        }
        let (project, task, attachment) =
            selectors(request.uri()).ok_or(AppError::FilesystemRequestFailed)?;
        let directory = crate::infrastructure::app_data::directory(app)
            .map_err(|_| AppError::FilesystemRequestFailed)?;
        let exported = super::acp_task_commands::acp_task_request(
            app.clone(),
            project,
            "attachment.export".into(),
            json!({"taskId":task,"attachmentId":attachment,"maxBytes":MAX_PREVIEW_BYTES}),
            None,
        )
        .await?;
        read_exported(&directory.join("engines/acp"), &attachment, &exported).await
    }
    .await;
    let mut response = http::Response::new(Vec::new());
    // 文本/PDF 预览使用 fetch；仅返回已按任务鉴权的正文，禁止浏览器长期缓存已撤销的引用。
    if main_webview && let Some(Some(origin)) = origin {
        response
            .headers_mut()
            .insert(http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    }
    response
        .headers_mut()
        .insert(http::header::VARY, http::HeaderValue::from_static("Origin"));
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    response.headers_mut().insert(
        http::header::X_CONTENT_TYPE_OPTIONS,
        http::HeaderValue::from_static("nosniff"),
    );
    // 附件媒体类型可来自输入元数据，作为文档嵌入时禁止其中的脚本和网络请求。
    response.headers_mut().insert(
        http::header::CONTENT_SECURITY_POLICY,
        http::HeaderValue::from_static("default-src 'none'; base-uri 'none'; form-action 'none'"),
    );
    match result {
        Ok((bytes, media_type)) => {
            *response.body_mut() = bytes;
            response
                .headers_mut()
                .insert(http::header::CONTENT_TYPE, media_type);
        }
        Err(_) => *response.status_mut() = http::StatusCode::NOT_FOUND,
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exported(path: &Path, size: u64) -> Value {
        json!({"path":path, "mediaType":"application/octet-stream",
            "attachment":{"id":"history-a","size":size,"mediaType":"application/pdf"}})
    }

    #[tokio::test]
    async fn attachment_preview_checks_path_size_and_nested_media_type() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("preview.pdf");
        std::fs::write(&path, b"%PDF-").unwrap();
        let valid = exported(&path, 5);
        let (body, content_type) = read_exported(root.path(), "history-a", &valid)
            .await
            .unwrap();
        assert_eq!(body, b"%PDF-");
        assert_eq!(content_type, "application/pdf");
        assert!(
            read_exported(root.path(), "history-b", &valid)
                .await
                .is_err()
        );

        let outside = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(outside.path(), b"%PDF-").unwrap();
        for invalid in [
            exported(Path::new("preview.pdf"), 5),
            exported(root.path(), 5),
            exported(outside.path(), 5),
            exported(&path, 4),
        ] {
            assert!(
                read_exported(root.path(), "history-a", &invalid)
                    .await
                    .is_err()
            );
        }

        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_PREVIEW_BYTES + 1)
            .unwrap();
        let oversized = exported(&path, MAX_PREVIEW_BYTES + 1);
        assert!(
            read_exported(root.path(), "history-a", &oversized)
                .await
                .is_err()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn attachment_preview_rejects_file_links_and_escaping_parent_links() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let file = outside.path().join("preview.pdf");
        std::fs::write(&file, b"%PDF-").unwrap();
        let link = root.path().join("link.pdf");
        let parent_link = root.path().join("outside");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        std::os::unix::fs::symlink(outside.path(), &parent_link).unwrap();
        for path in [link, parent_link.join("preview.pdf")] {
            assert!(
                read_exported(root.path(), "history-a", &exported(&path, 5))
                    .await
                    .is_err()
            );
        }
    }

    #[test]
    fn attachment_preview_cors_only_accepts_the_configured_origin() {
        let mut headers = http::HeaderMap::new();
        let app = "tauri://localhost";
        assert_eq!(allowed_origin(&headers, app), Some(None));
        headers.insert(http::header::ORIGIN, http::HeaderValue::from_static(app));
        assert_eq!(
            allowed_origin(&headers, app),
            Some(headers.get(http::header::ORIGIN))
        );
        for origin in ["null", "https://example.test", "http://localhost:1420"] {
            headers.insert(http::header::ORIGIN, http::HeaderValue::from_static(origin));
            assert_eq!(allowed_origin(&headers, app), None);
        }
    }

    #[test]
    fn attachment_query_should_preserve_scoped_identity() {
        let uri = "task-attachment://localhost/read?projectId=%E9%A1%B9%E7%9B%AE+%E7%A9%BA%E6%A0%BC&taskId=task-1&attachmentId=history-abc".parse().unwrap();
        assert_eq!(
            selectors(&uri),
            Some(("项目 空格".into(), "task-1".into(), "history-abc".into()))
        );
    }

    #[test]
    fn attachment_query_should_require_project_task_and_attachment() {
        for uri in [
            "http://task-attachment.localhost/read",
            "http://task-attachment.localhost/read?projectId=p&taskId=t",
            "http://task-attachment.localhost/read?projectId=p&taskId=&attachmentId=a",
        ] {
            assert_eq!(selectors(&uri.parse().unwrap()), None);
        }
    }
}
