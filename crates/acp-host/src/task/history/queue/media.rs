use super::*;

fn batch_dir(root: &Path, key: &str, batch: &str) -> Option<PathBuf> {
    if !legacy(batch) {
        return None;
    }
    folder(
        &folder(&folder(root, "queue-attachments", false)?, key, false)?,
        batch,
        false,
    )
}

pub(super) fn location<'a>(root: &Path, key: &str, id: &'a str) -> Option<(PathBuf, &'a str)> {
    let (base, stored) = if let Some(queue) = id.strip_prefix("queue-") {
        let (batch, tail) = queue.split_at_checked(36)?;
        (batch_dir(root, key, batch)?, tail.strip_prefix('-')?)
    } else {
        (
            folder(&folder(root, "history", false)?, "task-attachments", false)?,
            id,
        )
    };
    hex(stored.strip_prefix("history-")?).then_some((base, stored))
}

pub(super) fn stage(
    root: &Path,
    key: &str,
    task: &str,
    batch: &str,
    input: &Value,
) -> Option<Vec<Value>> {
    let dir = batch_dir(root, key, batch)?;
    let mut pending = attachments::Pending::new(&dir, task.to_owned());
    let mut refs = Vec::new();
    let mut budget = workspace::AttachmentBudget::default();
    // 保持旧宿主的附件顺序。图片只保存原图，缩略图与 Agent 文件链接留到实际发送时生成。
    for field in ["images", "textAttachments", "directories", "files"] {
        let Some(entries) = input.get(field) else {
            continue;
        };
        for entry in entries.as_array()? {
            let item = match field {
                "images" => {
                    let path = Path::new(absolute(&entry["path"])?);
                    let name = path.file_name()?.to_str()?;
                    if name.chars().count() > 255 || name.chars().any(char::is_control) {
                        return None;
                    }
                    let bytes =
                        attachments::read(path, workspace::max_content_bytes("image").ok()?)?;
                    budget.add("image", bytes.len() as u64).ok()?;
                    let mime = entry["mediaType"].as_str()?;
                    if workspace::media_type("", &bytes) != mime {
                        return None;
                    }
                    pending.save(name, "image", mime, &bytes)?
                }
                "textAttachments" => {
                    pending.text(entry["name"].as_str()?.into(), entry["text"].as_str()?)?
                }
                "directories" => {
                    let path = absolute(&entry["path"])?;
                    let real = fs::canonicalize(path).ok()?;
                    if !real.is_dir() || project_path(&real) != path {
                        return None;
                    }
                    pending.save(
                        entry["name"].as_str()?,
                        "directory",
                        "inode/directory",
                        path.as_bytes(),
                    )?
                }
                _ => {
                    let (source, size) = attachments::open(
                        Path::new(absolute(&entry["path"])?),
                        workspace::max_content_bytes("file").ok()?,
                    )?;
                    if size == 0 {
                        return None;
                    }
                    budget.add("file", size as u64).ok()?;
                    pending.file(
                        source,
                        size,
                        entry["name"].as_str()?,
                        entry["mediaType"].as_str()?,
                        None,
                    )?
                }
            };
            refs.push(json!({"id":format!("queue-{batch}-{}",item["id"].as_str()?)}));
        }
    }
    pending.publish_batch()?;
    Some(refs)
}

// 不只检查引用文件名。目录授权、正文摘要与任务必须共同匹配原始附件 ID。
fn verified(base: &Path, key: &str, task: &str, stored: &str) -> Option<Value> {
    let record = reference(base, key, stored)?;
    let item = &record["attachment"];
    let size = usize::try_from(item["size"].as_u64()?).ok()?;
    let expected = attachments::identity(
        task,
        item["kind"].as_str()?,
        item["mediaType"].as_str()?,
        item["name"].as_str()?,
        size,
        record["blobKey"].as_str()?,
    )?;
    (size > 0 && expected == stored).then_some(record)
}

pub(in crate::task::history) async fn export(
    host: &Host,
    scope: &Value,
    id: &str,
    attachment: &str,
    max: u64,
    cancel: &CancellationToken,
) -> Option<Value> {
    // 即使回收失败，已删除或被编辑移除的队列附件也不能继续导出。
    metadata(host, scope, id, cancel).await?;
    let root = host.agents.history_dir()?.parent()?.to_owned();
    let key = encode_lower_hex(Sha256::digest(id.as_bytes()));
    let list = json!({"action":"list","taskId":id,"projectId":scope["id"]});
    let (rows, _) = load(host, &list, &root, &key, cancel).await?;
    if !rows.as_array()?.iter().any(|r| {
        r["input"]["attachments"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v["id"] == attachment))
    }) {
        return None;
    }
    if legacy(attachment) {
        let mut files = host
            .call(
                "acp.queue",
                json!({"projectId":scope["id"],"taskId":id,"action":"legacyAttachments"}),
            )
            .await?;
        return Some(
            files
                .as_array_mut()?
                .iter_mut()
                .find(|f| {
                    f["attachment"]["id"] == attachment
                        && f["attachment"]["size"].as_u64().is_some_and(|n| n <= max)
                })?
                .take(),
        );
    }
    let task = id.to_owned();
    let name = attachment.to_owned();
    tokio::task::spawn_blocking(move || {
        let (dir, stored) = location(&root, &key, &name)?;
        let record = verified(&dir, &key, &task, stored)?;
        let mut result = attachments::export_from(&dir, &key, &record, max)?;
        result["attachment"]["id"] = json!(name);
        Some(result)
    })
    .await
    .ok()?
}

pub(super) async fn resolve(host: &Host, row: &Value) -> Option<Value> {
    let refs = row["input"]["attachments"].as_array()?;
    let mut input = json!({"text":row["input"]["text"],"files":[],"images":[],"skills":[],"textAttachments":[]});
    if refs.is_empty() {
        return Some(input);
    }
    if refs.len() > 1500 {
        return None;
    }
    let old = if refs.iter().any(|f| f["id"].as_str().is_some_and(legacy)) {
        host.call("acp.queue",json!({"projectId":row["projectId"],"taskId":row["taskId"],"action":"legacyAttachments"})).await?
    } else {
        json!([])
    };
    let root = host.agents.history_dir()?.parent()?.to_owned();
    let task = row["taskId"].as_str()?.to_owned();
    let refs = refs.clone();
    tokio::task::spawn_blocking(move || {
        let key = encode_lower_hex(Sha256::digest(task.as_bytes()));
        let mut budget = workspace::AttachmentBudget::default();
        let mut remaining = workspace::max_content_bytes("text")
            .ok()?
            .checked_sub(input["text"].as_str()?.len())?;
        for file in refs {
            let id = file["id"].as_str()?;
            let (item, path) = if legacy(id) {
                let old = old
                    .as_array()?
                    .iter()
                    .find(|v| v["attachment"]["id"] == id)?;
                (
                    old["attachment"].clone(),
                    PathBuf::from(absolute(&old["path"])?),
                )
            } else {
                let (dir, stored) = location(&root, &key, id)?;
                let record = verified(&dir, &key, &task, stored)?;
                let item = &record["attachment"];
                let kind = item["kind"].as_str()?;
                let size = usize::try_from(item["size"].as_u64()?).ok()?;
                let name = item["name"].as_str()?;
                if kind == "directory" || kind == "text" {
                    if kind == "directory" {
                        if size > 32768 || item["mediaType"] != "inode/directory" {
                            return None;
                        }
                        let path = attachments::utf8_body(&dir, &key, &record, size)?;
                        if input.get("directories").is_none() {
                            input["directories"] = json!([]);
                        }
                        input["directories"]
                            .as_array_mut()?
                            .push(json!({"name":name,"path":path}));
                    } else {
                        remaining = remaining.checked_sub(size)?.checked_sub(name.len())?;
                        if item["mediaType"] != "text/plain" {
                            return None;
                        }
                        let text = attachments::utf8_body(&dir, &key, &record, size)?;
                        input["textAttachments"]
                            .as_array_mut()?
                            .push(json!({"name":name,"text":text}));
                    }
                    continue;
                }
                budget.add(kind, size as u64).ok()?;
                let exported = attachments::export_from(&dir, &key, &record, size as u64)?;
                (item.clone(), PathBuf::from(absolute(&exported["path"])?))
            };
            let name = &item["name"];
            let mime = &item["mediaType"];
            match item["kind"].as_str()? {
                "image" => input["images"]
                    .as_array_mut()?
                    .push(json!({"path":path,"mediaType":mime,"detail":"auto"})),
                "file" => input["files"]
                    .as_array_mut()?
                    .push(json!({"path":path,"mediaType":mime,"name":name})),
                "text" => {
                    let bytes = attachments::read(&path, remaining)?;
                    remaining = remaining.checked_sub(bytes.len() + name.as_str()?.len())?;
                    input["textAttachments"]
                        .as_array_mut()?
                        .push(json!({"name":name,"text":String::from_utf8(bytes).ok()?}));
                }
                _ => return None,
            }
        }
        turn::validate_input(&input, 0)?;
        Some(input)
    })
    .await
    .ok()?
}
