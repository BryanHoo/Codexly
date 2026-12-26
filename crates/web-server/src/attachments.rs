use super::*;
use axum::{
    extract::{Multipart, Path, Query},
    http::HeaderMap,
};
use codexly_service::{encoding::encode_lower_hex, workspace};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio::io::AsyncWriteExt;

fn too_large() -> Response {
    error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "INVALID_REQUEST",
        "Attachment is too large",
    )
}
fn unavailable() -> Response {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "INTERNAL_ERROR",
        "Attachment storage unavailable",
    )
}
pub async fn upload(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    headers: HeaderMap,
    mut form: Multipart,
) -> Result<Response, Response> {
    let project = catalog::scope(&path).ok_or_else(missing)?;
    submissions::project(&state, project).await?;
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .filter(|k| !k.trim().is_empty() && k.len() <= 256)
        .ok_or_else(invalid)?;
    let kind = &path["kind"];
    let limit = workspace::max_content_bytes(kind).map_err(|_| invalid())?;
    let mut field = form
        .next_field()
        .await
        .map_err(|_| invalid())?
        .filter(|f| f.name() == Some("attachment"))
        .ok_or_else(invalid)?;
    let name = field
        .file_name()
        .filter(|name| {
            !name.is_empty()
                && name.len() <= 255
                && !matches!(*name, "." | "..")
                && !name.contains(['/', '\\', ':', '\r', '\n', '\0'])
        })
        .ok_or_else(invalid)?
        .to_owned();
    // 先流式写入独占临时目录。断开连接或验证失败时由 TempDir 清理未完成文件。
    let temp = tempfile::tempdir().map_err(|_| unavailable())?;
    let source = temp.path().join(&name);
    let mut output = tokio::fs::File::create_new(&source)
        .await
        .map_err(|_| unavailable())?;
    let mut size = 0;
    while let Some(chunk) = field.chunk().await.map_err(|_| invalid())? {
        size += chunk.len();
        if size > limit {
            return Err(too_large());
        }
        output.write_all(&chunk).await.map_err(|_| unavailable())?;
    }
    drop(field);
    if size == 0 || form.next_field().await.map_err(|_| invalid())?.is_some() {
        return Err(invalid());
    }
    output.flush().await.map_err(|_| unavailable())?;
    drop(output);
    register(&state, project, kind, key, &source).await
}

pub async fn import_host(
    State(state): State<App>,
    Path(params): Path<HashMap<String, String>>,
    headers: HeaderMap,
    body: Input,
) -> Result<Response, Response> {
    let project = catalog::scope(&params).ok_or_else(missing)?;
    submissions::project(&state, project).await?;
    let key = headers
        .get("idempotency-key")
        .and_then(|k| k.to_str().ok())
        .ok_or_else(invalid)?;
    let Json(input) = body.map_err(|_| invalid())?;
    let kind = &params["kind"];
    if !matches!(kind.as_str(), "file" | "image" | "directory")
        || input.as_object().is_none_or(|p| p.len() != 1)
    {
        return Err(invalid());
    }
    let source = std::path::Path::new(input["path"].as_str().ok_or_else(invalid)?);
    if !source.is_absolute()
        || !tokio::fs::symlink_metadata(source)
            .await
            .is_ok_and(|m| m.is_file() || m.is_dir())
    {
        return Err(invalid());
    }
    let source = tokio::fs::canonicalize(source)
        .await
        .map_err(|_| invalid())?;
    if !catalog::allowed(&state, &source).await {
        return Err(invalid());
    }
    register(&state, project, kind, key, &source).await
}

async fn register(
    state: &Server,
    project: &str,
    kind: &str,
    key: &str,
    source: &std::path::Path,
) -> Result<Response, Response> {
    let (imported, dir) = workspace::import_web_attachment(
        &state.config.application_directory,
        project,
        kind,
        source.to_str().ok_or_else(invalid)?,
    )
    .await
    .map_err(|e| match e {
        workspace::WorkspaceError::AttachmentTooLarge { .. } => too_large(),
        workspace::WorkspaceError::InvalidPath => invalid(),
        _ => unavailable(),
    })?;
    let mut item = imported.attachment;
    // Web 只公开不含本地路径的标识。实际路径由 Rust 生成并按项目登记，禁止客户端指定。
    let public = encode_lower_hex(Sha256::digest(json!([project, key]).to_string()));
    let metadata = json!(item);
    let mut stored = state
        .catalog
        .register_upload(project.to_owned(), public.clone(), metadata.clone(), dir)
        .await
        .map_err(|_| unavailable())?;
    // 独占目录不同，但文件名仍是仓储按项目、原名和内容计算的摘要。
    fn digest(path: &str) -> Option<&std::ffi::OsStr> {
        std::path::Path::new(path).file_name()
    }
    let same_content = stored["id"]
        .as_str()
        .is_some_and(|id| digest(id) == digest(&item.id));
    stored["id"] = json!(item.id);
    if !same_content || stored != metadata {
        return Err(error(
            StatusCode::CONFLICT,
            "IDEMPOTENCY_CONFLICT",
            "Attachment has changed",
        ));
    }
    item.id = public;
    Ok((StatusCode::CREATED, Json(json!({"attachment":item}))).into_response())
}

// 宿主已持久化独立副本后再消费。清理失败不能把已接受的提交变成可重试错误。
pub async fn consume(state: &Server, project: &str, refs: &Value) {
    if refs.as_array().is_some_and(|items| !items.is_empty())
        && state
            .catalog
            .call(
                "attachment.consume",
                json!({"projectId":project,"attachments":refs}),
            )
            .await
            .is_err()
    {
        eprintln!("临时附件标记失败，将按有效期回收");
    }
}

pub async fn collect(state: App) {
    loop {
        if state.catalog.collect_uploads().await.is_err() {
            eprintln!("临时附件回收失败，将稍后重试");
        }
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }
}

pub async fn prompt(state: &Server, project: &str, input: &Value) -> Result<Value, Response> {
    prepare(Some((state, project)), input, None).await
}

/// 该入口仅接收从计划资源表校验整包摘要后还原的副本。HTTP 传入的引用始终查项目上传表。
pub async fn restored_prompt(prompt: Value) -> Result<Value, Response> {
    prepare(None, &prompt, None).await
}

fn upload_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

pub async fn queue_prompt(
    state: &Server,
    project: &str,
    scope: &Value,
    item: &str,
    params: &mut Value,
    input: &Value,
) -> Result<(), Response> {
    let refs = input["attachments"]
        .as_array()
        .filter(|a| a.len() <= codexly_service::workspace::MAX_ATTACHMENT_REFS)
        .ok_or_else(invalid)?;
    let mut retained = Vec::new();
    for reference in refs {
        let id = reference["id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 256)
            .ok_or_else(invalid)?;
        if !upload_id(id) {
            retained.push(id);
        }
    }
    if retained.is_empty() {
        params["input"] = prompt(state, project, input).await?;
        return Ok(());
    }
    // 仅使用该项目、任务和队列条目下的可信元数据核算混合附件限额。原引用不重新导出或复制。
    let list = host::call(state, "queue.list", params.clone(), scope.clone()).await?;
    let owned = list["data"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"] == item))
        .and_then(|row| row["attachments"].as_array())
        .ok_or_else(attachment_missing)?;
    params["input"] = prepare(Some((state, project)), input, Some(owned)).await?;
    params["retainedAttachmentIds"] = json!(retained);
    Ok(())
}

async fn prepare(
    upload: Option<(&Server, &str)>,
    input: &Value,
    owned: Option<&[Value]>,
) -> Result<Value, Response> {
    let text = input["text"]
        .as_str()
        .filter(|s| s.encode_utf16().count() <= 100000)
        .ok_or_else(invalid)?;
    let attachments = input["attachments"].as_array().ok_or_else(invalid)?;
    let skills = input["skills"].as_array().ok_or_else(invalid)?;
    if input["type"] != "prompt"
        || (text.is_empty() && attachments.is_empty() && skills.is_empty())
        || attachments.len() > codexly_service::workspace::MAX_ATTACHMENT_REFS
    {
        return Err(invalid());
    }
    let mut budget = workspace::AttachmentBudget::default();
    let (mut files, mut images, mut texts) = (vec![], vec![], vec![]);
    let mut directories = Vec::new();
    let mut inline = workspace::InlineTextBudget::new(text);
    for reference in attachments {
        let (item, path, size) = if let Some((state, project)) = upload {
            let id = reference["id"].as_str().ok_or_else(invalid)?;
            if reference != &json!({"id":id}) {
                return Err(invalid());
            }
            if !upload_id(id) {
                let item = owned
                    .ok_or_else(invalid)?
                    .iter()
                    .find(|a| a["id"] == id)
                    .ok_or_else(attachment_missing)?;
                let kind = item["kind"].as_str().ok_or_else(invalid)?;
                let size = item["size"].as_u64().ok_or_else(invalid)?;
                if kind != "directory" && budget.add(kind, size).is_err() {
                    return Err(too_large());
                }
                continue;
            }
            lookup(state, project, id).await?
        } else {
            (
                reference.clone(),
                PathBuf::from(reference["id"].as_str().ok_or_else(invalid)?),
                reference["size"].as_u64().ok_or_else(invalid)?,
            )
        };
        let kind = item["kind"].as_str().ok_or_else(invalid)?;
        if kind == "directory" {
            let (state, _) = upload.ok_or_else(invalid)?;
            let target = tokio::fs::read_to_string(&path)
                .await
                .map_err(|_| invalid())?;
            let target = tokio::fs::canonicalize(target)
                .await
                .map_err(|_| invalid())?;
            if !catalog::allowed(state, &target).await
                || !tokio::fs::metadata(&target).await.is_ok_and(|m| m.is_dir())
            {
                return Err(invalid());
            }
            directories.push(json!({"path":target,"name":item["name"]}));
            continue;
        }
        if budget.add(kind, size).is_err() {
            return Err(too_large());
        }
        match kind {
            "file" | "text" => {
                if kind == "text"
                    && let Some(content) = inline
                        .read(&path, item["name"].as_str().ok_or_else(invalid)?, size)
                        .await
                        .map_err(|_| invalid())?
                {
                    texts.push(json!({"name":item["name"],"text":content}));
                } else {
                    files.push(
                        json!({"name":item["name"],"mediaType":item["mediaType"],"path":path}),
                    )
                }
            }
            "image" => {
                images.push(json!({"detail":"auto","mediaType":item["mediaType"],"path":path}))
            }
            _ => return Err(invalid()),
        }
    }
    let mut result =
        json!({"text":text,"skills":skills,"files":files,"images":images,"textAttachments":texts});
    if !directories.is_empty() {
        result["directories"] = json!(directories)
    }
    Ok(result)
}

fn attachment_missing() -> Response {
    error(
        StatusCode::NOT_FOUND,
        "ATTACHMENT_NOT_FOUND",
        "Attachment not found",
    )
}

pub async fn lookup(
    state: &Server,
    project: &str,
    id: &str,
) -> Result<(Value, PathBuf, u64), Response> {
    let mut item = state
        .catalog
        .call("attachment.read", json!({"projectId":project,"id":id}))
        .await
        .map_err(|_| unavailable())?;
    if item.is_null() {
        // 旧数据不写入长期上传索引。删除待办后，遗留的内容文件不能继续通过该公开 ID 下载。
        let (metadata, bytes) = state
            .catalog
            .todo_attachment(project, id)
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(attachment_missing)?;
        let restored = workspace::store_attachment(
            &state.config.application_directory,
            project,
            metadata["kind"].as_str().ok_or_else(invalid)?,
            metadata["name"].as_str().ok_or_else(invalid)?,
            &bytes,
        )
        .await
        .map_err(|_| attachment_missing())?;
        item = metadata;
        item["id"] = json!(restored.attachment.id);
    }
    let location = item["id"].as_str().ok_or_else(attachment_missing)?;
    let path =
        workspace::validate_attachment(&state.config.application_directory, project, location)
            .await
            .map_err(|_| attachment_missing())?;
    let size = tokio::fs::metadata(&path)
        .await
        .map_err(|_| attachment_missing())?
        .len();
    let kind = item["kind"].as_str().ok_or_else(invalid)?;
    if item["size"] != size
        || size
            > if kind == "directory" {
                32768
            } else {
                workspace::max_content_bytes(kind).map_err(|_| invalid())? as u64
            }
    {
        return Err(invalid());
    }

    Ok((item, path, size))
}

pub async fn read(
    State(state): State<App>,
    Path(params): Path<HashMap<String, String>>,
    req: Request,
) -> Result<Response, Response> {
    let project = catalog::scope(&params).ok_or_else(missing)?;
    submissions::project(&state, project).await?;
    let (item, path, _) = lookup(&state, project, &params["kind"]).await?;
    // 目录引用文件只保存宿主机路径，仅供提交时解析，不能作为正文下载。
    if item["kind"] == "directory" {
        return Err(attachment_missing());
    }
    let content_type = item["mediaType"]
        .as_str()
        .and_then(|s| HeaderValue::from_str(s).ok())
        .ok_or_else(invalid)?;
    let mut response = tower_http::services::ServeFile::new(path)
        .try_call(req)
        .await
        .map_err(|_| attachment_missing())?
        .into_response();
    response.headers_mut().insert("content-type", content_type);
    Ok(response)
}

async fn export(
    state: &Server,
    params: &HashMap<String, String>,
    thumbnail: bool,
    range: Option<&str>,
) -> Result<Value, Response> {
    let project = catalog::scope(params).ok_or_else(missing)?;
    let task = &params["task"];
    let id = &params["attachment"];
    if id.is_empty() || id.encode_utf16().count() > 256 {
        return Err(invalid());
    }
    let scope = tasks::scope(state, project, task).await?;
    // 必须由宿主在任务作用域内核对历史或队列引用，不能用项目级公开上传 ID 代替任务授权。
    let mut request = json!({"taskId":task,"attachmentId":id,"thumbnail":thumbnail});
    if let Some(range) = range {
        request["range"] = json!(range);
    }
    let exported = host::call(state, "attachment.export", request, scope).await?;
    if exported["attachment"]["id"] != *id {
        return Err(attachment_missing());
    }
    Ok(exported)
}

async fn exported_path(exported: &Value) -> Result<PathBuf, Response> {
    let file = PathBuf::from(exported["path"].as_str().ok_or_else(attachment_missing)?);
    let item = &exported["attachment"];
    if !file.is_absolute()
        || !tokio::fs::symlink_metadata(&file)
            .await
            .is_ok_and(|m| m.is_file() && item["size"] == m.len())
    {
        return Err(attachment_missing());
    }
    Ok(file)
}

pub async fn history(
    State(state): State<App>,
    Path(params): Path<HashMap<String, String>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let thumbnail = query.get("thumbnail").is_some_and(|v| v == "1");
    // 条件请求仍交给文件流处理 304，旧宿主或大范围返回路径时也沿用原有校验。
    let range = headers
        .get("range")
        .and_then(|v| v.to_str().ok())
        .filter(|s| s.len() <= 128 && !thumbnail && !headers.contains_key("if-none-match"));
    let exported = export(&state, &params, thumbnail, range).await?;
    let item = &exported["attachment"];
    let kind = item["kind"].as_str().ok_or_else(invalid)?;
    let limit = workspace::max_content_bytes(kind).map_err(|_| invalid())?;
    let size = item["size"]
        .as_u64()
        .filter(|v| *v <= limit as u64)
        .ok_or_else(too_large)?;
    let name = item["name"].as_str().unwrap_or("attachment");
    // 任务授权和摘要核验由宿主完成，历史 ID 含内容摘要，旧队列 ID 仍按不可变引用隔离。
    let etag = format!(
        "\"{}\"",
        encode_lower_hex(Sha256::digest(format!(
            "{}:{thumbnail}",
            params["attachment"]
        )))
    );
    let (mut response, mime) = if let Some(part) = exported.get("range") {
        let page =
            workspace::AttachmentRange::decode(part, range.ok_or_else(attachment_missing)?, size)
                .ok_or_else(attachment_missing)?;
        let mime = workspace::media_type("", &page.prefix);
        let response = Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header("etag", &etag)
            .header("x-content-type-options", "nosniff")
            .header("accept-ranges", "bytes")
            .header("content-length", page.bytes.len())
            .header(
                "content-range",
                format!("bytes {}-{}/{size}", page.start, page.end),
            )
            .body(axum::body::Body::from(page.bytes))
            .map_err(|_| invalid())?;
        (response, mime)
    } else {
        let path = exported_path(&exported).await?;
        let mut file = tokio::fs::File::open(path)
            .await
            .map_err(|_| attachment_missing())?;
        let metadata = file.metadata().await.map_err(|_| attachment_missing())?;
        if !metadata.is_file() || metadata.len() != size {
            return Err(attachment_missing());
        }
        let mime = super::workspace::sniff(&mut file, size)
            .await
            .map_err(|_| attachment_missing())?;
        (
            super::workspace::stream_file(file, size, &headers, Some(&etag)).await?,
            mime,
        )
    };
    let mime = if kind == "text" {
        "text/plain; charset=utf-8"
    } else {
        mime
    };
    let h = response.headers_mut();
    h.insert("content-type", HeaderValue::from_static(mime));
    h.insert(
        "cache-control",
        HeaderValue::from_static("private, max-age=300"),
    );
    if mime == "application/pdf" {
        h.insert(
            "content-disposition",
            super::workspace::disposition("inline", name).ok_or_else(invalid)?,
        );
    }
    Ok(response)
}

pub async fn open(
    State(state): State<App>,
    Path(params): Path<HashMap<String, String>>,
    body: Input,
) -> Result<Json<Value>, Response> {
    if body.map_err(|_| invalid())?.0 != json!({}) {
        return Err(invalid());
    }
    let exported = export(&state, &params, false, None).await?;
    let path = exported_path(&exported).await?;
    if exported["attachment"]["kind"] != "file" {
        return Err(invalid());
    }
    workspace::open_path("system-default", &path)
        .await
        .map_err(|_| {
            error(
                StatusCode::BAD_GATEWAY,
                "PROVIDER_ERROR",
                "Attachment could not be opened",
            )
        })?;
    Ok(Json(
        json!({"attachmentId":params["attachment"],"status":"opened"}),
    ))
}
