use serde_json::{Value, json};
use std::path::Path;
use tauri::{AppHandle, http};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::error::AppError;

// 自定义 URI 需要把每段完整交给 WebView。按请求范围读取，大图只允许一份在途缓冲。
const RANGE_BYTES: u64 = 2 * 1024 * 1024;
static LARGE_READ: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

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
    range: Option<&http::HeaderValue>,
) -> Result<http::Response<Vec<u8>>, AppError> {
    let invalid = || AppError::FilesystemRequestFailed;
    let item = &exported["attachment"];
    let size = item["size"].as_u64().ok_or_else(invalid)?;
    let limit =
        codexly_service::workspace::max_content_bytes(item["kind"].as_str().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
    if item["id"] != attachment_id || size == 0 || size > limit as u64 {
        return Err(invalid());
    }
    let media_type = item["mediaType"]
        .as_str()
        .and_then(|value| http::HeaderValue::from_str(value).ok())
        .unwrap_or_else(|| http::HeaderValue::from_static("application/octet-stream"));
    let mut response = http::Response::builder()
        .header("accept-ranges", "bytes")
        .header("content-type", media_type);
    // 小段预览由宿主按块复验后直接返回。未请求 Range 时不得接受局部正文。
    if let Some(part) = exported.get("range") {
        let header = range.and_then(|v| v.to_str().ok()).ok_or_else(invalid)?;
        let page = codexly_service::workspace::AttachmentRange::decode(part, header, size)
            .ok_or_else(invalid)?;
        return response
            .status(http::StatusCode::PARTIAL_CONTENT)
            .header(
                "content-range",
                format!("bytes {}-{}/{size}", page.start, page.end),
            )
            .header("content-length", page.bytes.len())
            .body(page.bytes)
            .map_err(|_| invalid());
    }
    let path = Path::new(exported["path"].as_str().ok_or_else(invalid)?);
    if !path.is_absolute() {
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
    let mut file = options.open(&path).await.map_err(|_| invalid())?;
    let metadata = file.metadata().await.map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() != size {
        return Err(invalid());
    }
    let len = if let Some(header) = range {
        let Some((start, end)) = header
            .to_str()
            .ok()
            .and_then(|r| codexly_service::workspace::byte_range(r, size))
        else {
            return response
                .status(http::StatusCode::RANGE_NOT_SATISFIABLE)
                .header("content-range", format!("bytes */{size}"))
                .body(Vec::new())
                .map_err(|_| invalid());
        };
        let end = end.min(start + RANGE_BYTES - 1);
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|_| invalid())?;
        response = response
            .status(http::StatusCode::PARTIAL_CONTENT)
            .header("content-range", format!("bytes {start}-{end}/{size}"));
        end - start + 1
    } else {
        size
    };
    let _slot = if len > RANGE_BYTES {
        Some(LARGE_READ.acquire().await.map_err(|_| invalid())?)
    } else {
        None
    };
    let mut bytes = vec![0; len as usize];
    file.read_exact(&mut bytes).await.map_err(|_| invalid())?;
    if file.metadata().await.map_err(|_| invalid())?.len() != size {
        return Err(invalid());
    }
    response
        .header("content-length", len)
        .body(bytes)
        .map_err(|_| invalid())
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
        let thumbnail = request
            .uri()
            .query()
            .is_some_and(|q| q.split('&').any(|s| s == "thumbnail=1"));
        let mut params = json!({"taskId":task,"attachmentId":attachment,"thumbnail":thumbnail});
        let range = request.headers().get(http::header::RANGE);
        if !thumbnail
            && let Some(header) = range
                .and_then(|v| v.to_str().ok())
                .filter(|v| v.len() <= 128)
        {
            params["range"] = json!(header);
        }
        let exported = super::acp_task_commands::acp_task_request(
            app.clone(),
            project,
            "attachment.export".into(),
            params,
            None,
        )
        .await?;
        read_exported(
            &directory.join("engines/acp"),
            &attachment,
            &exported,
            range,
        )
        .await
    }
    .await;
    let mut response = result.unwrap_or_else(|_| {
        let mut response = http::Response::new(Vec::new());
        *response.status_mut() = http::StatusCode::NOT_FOUND;
        response
    });
    // 文本/PDF 预览使用 fetch；仅返回已按任务鉴权的正文，禁止浏览器长期缓存已撤销的引用。
    if main_webview && let Some(Some(origin)) = origin {
        response.headers_mut().insert(
            http::header::ACCESS_CONTROL_EXPOSE_HEADERS,
            http::HeaderValue::from_static("Content-Range"),
        );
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
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exported(path: &Path, size: u64) -> Value {
        json!({"path":path, "mediaType":"application/octet-stream",
            "attachment":{"id":"history-a","kind":"file","size":size,"mediaType":"application/pdf"}})
    }

    #[tokio::test]
    async fn attachment_preview_checks_path_size_and_nested_media_type() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("preview.pdf");
        std::fs::write(&path, b"%PDF-").unwrap();
        let valid = exported(&path, 5);
        let response = read_exported(root.path(), "history-a", &valid, None)
            .await
            .unwrap();
        assert_eq!(response.body(), b"%PDF-");
        assert_eq!(response.headers()["content-type"], "application/pdf");
        assert!(
            read_exported(root.path(), "history-b", &valid, None)
                .await
                .is_err()
        );

        let mut inline = valid.clone();
        inline.as_object_mut().unwrap().remove("path");
        inline["range"] = json!({"start":1, "data":"UERG", "prefix":"JVBERi0"});
        let range = http::HeaderValue::from_static("bytes=1-3");
        let part = read_exported(root.path(), "history-a", &inline, Some(&range))
            .await
            .unwrap();
        assert_eq!(part.status(), 206);
        assert_eq!(part.headers()["content-range"], "bytes 1-3/5");
        assert_eq!(part.headers()["content-type"], "application/pdf");
        assert_eq!(part.body(), b"PDF");
        assert!(
            read_exported(root.path(), "history-a", &inline, None)
                .await
                .is_err()
        );
        assert!(
            read_exported(root.path(), "history-b", &inline, Some(&range))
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
                read_exported(root.path(), "history-a", &invalid, None)
                    .await
                    .is_err()
            );
        }

        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(17 * 1024 * 1024)
            .unwrap();
        let large = exported(&path, 17 * 1024 * 1024);
        let range = http::HeaderValue::from_static("bytes=1-3");
        let part = read_exported(root.path(), "history-a", &large, Some(&range))
            .await
            .unwrap();
        assert_eq!(part.status(), 206);
        assert_eq!(part.headers()["content-range"], "bytes 1-3/17825792");
        assert_eq!(part.body(), b"PDF");
        let bad = http::HeaderValue::from_static("bytes=17825792-");
        assert_eq!(
            read_exported(root.path(), "history-a", &large, Some(&bad))
                .await
                .unwrap()
                .status(),
            416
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
                read_exported(root.path(), "history-a", &exported(&path, 5), None)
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
