use crate::acp_plan_service::{PlanError as AppError, SOURCE};
use crate::{local_catalog::LocalCatalog, workspace};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

// 沿用已有任务目录名，旧队列和在途计划升级后仍能恢复。
fn task_scope(task: &str) -> String {
    format!(
        "queued-{}",
        crate::encoding::encode_lower_hex(Sha256::digest(task.as_bytes()))
    )
}

pub async fn discard_task(directory: &Path, task: &str) -> Result<(), AppError> {
    let parent = workspace::attachment_directory(directory, &task_scope(task)).await?;
    let mut entries = match tokio::fs::read_dir(parent).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(AppError::FilesystemRequestFailed),
    };
    // 只回收本任务的计划副本，普通队列文件、目录和历史附件保持原所有权。
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?
    {
        let name = entry.file_name();
        let is_owned = name
            .to_str()
            .and_then(|s| s.strip_prefix("acp-plan-"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id));
        if is_owned
            && entry
                .file_type()
                .await
                .map_err(|_| AppError::FilesystemRequestFailed)?
                .is_dir()
        {
            remove_cache(&entry.path()).await?;
        }
    }
    Ok(())
}
async fn remove_cache(path: &Path) -> Result<(), AppError> {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(AppError::FilesystemRequestFailed),
    }
}

pub async fn restore(
    directory: &Path,
    catalog: &LocalCatalog,
    plan: &Value,
    task: &str,
    cancel: &CancellationToken,
) -> Result<Value, AppError> {
    check_cancelled(cancel)?;
    if !matches!(plan["source"].as_str(), Some("desktop" | "web")) {
        return Err(AppError::ScheduledTaskInvalid);
    }
    let scope = json!({"source":plan["source"],"scheduleId":plan["scheduleId"],"projectId":plan["definition"]["projectId"],"expectedRevision":plan["revision"]});
    let resources = catalog.call("acp.resource.list", scope.clone()).await?;
    let resources = resources.as_array().ok_or(AppError::ScheduledTaskInvalid)?;
    let prompt = &plan["definition"]["prompt"];
    let refs = prompt["attachments"]
        .as_array()
        .ok_or(AppError::ScheduledTaskInvalid)?;
    let mut by_id = HashMap::new();
    for r in resources {
        let id = r["attachment"]["id"]
            .as_str()
            .ok_or(AppError::ScheduledTaskInvalid)?;
        if by_id.insert(id, r).is_some() {
            return Err(AppError::ScheduledTaskInvalid);
        }
    }
    let mut ids = HashSet::new();
    for reference in refs {
        let id = reference["id"]
            .as_str()
            .ok_or(AppError::ScheduledTaskInvalid)?;
        if !by_id.contains_key(id) || !ids.insert(id) {
            return Err(AppError::ScheduledTaskInvalid);
        }
    }
    if resources.len() != refs.len() {
        return Err(AppError::ScheduledTaskInvalid);
    }
    if refs.is_empty() {
        return Ok(prompt.clone());
    }
    // 使用现有任务附件授权目录，并为本轮单独建子目录，不能直接暴露永久资源令牌。
    let parent = workspace::attachment_directory(directory, &task_scope(task)).await?;
    tokio::fs::create_dir_all(&parent)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let output = parent.join(format!("acp-plan-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir(&output)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let result = async {
        let mut attachments = Vec::new();
        for (index, reference) in refs.iter().enumerate() {
            check_cancelled(cancel)?;
            let r = by_id
                .get(
                    reference["id"]
                        .as_str()
                        .ok_or(AppError::ScheduledTaskInvalid)?,
                )
                .ok_or(AppError::ScheduledTaskInvalid)?;
            let extension = match r["attachment"]["kind"].as_str() {
                Some("file") => "bin",
                Some("text") => "txt",
                Some("image") => match r["attachment"]["mediaType"].as_str() {
                    Some("image/png") => "png",
                    Some("image/jpeg") => "jpg",
                    Some("image/gif") => "gif",
                    Some("image/webp") => "webp",
                    _ => return Err(AppError::ScheduledTaskInvalid),
                },
                _ => return Err(AppError::ScheduledTaskInvalid),
            };
            let path = output.join(format!("{index}.{extension}"));
            write_resource(catalog, &scope, r, &path, cancel).await?;
            let mut attachment = r["attachment"].clone();
            attachment["id"] = json!(path);
            attachments.push(attachment);
        }
        check_cancelled(cancel)?;
        let mut input = prompt.clone();
        input["attachments"] = json!(attachments);
        Ok(input)
    }
    .await;
    if result.is_err() {
        remove_cache(&output).await?;
    }
    result
}

async fn write_resource(
    catalog: &LocalCatalog,
    scope: &Value,
    resource: &Value,
    path: &Path,
    cancel: &CancellationToken,
) -> Result<(), AppError> {
    let size = resource["attachment"]["size"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or(AppError::ScheduledTaskInvalid)?;
    let digest = resource["digest"]
        .as_str()
        .ok_or(AppError::ScheduledTaskInvalid)?;
    let mut key = scope.clone();
    key["token"] = resource["token"].clone();
    let mut file = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let mut hash = Sha256::new();
    let mut offset = 0;
    let result = async {
        while offset < size {
            check_cancelled(cancel)?;
            let bytes = catalog
                .read_plan_resource_chunk(key.clone(), offset)
                .await?
                .filter(|b| !b.is_empty())
                .ok_or(AppError::ScheduledTaskInvalid)?;
            if bytes.len() as i64 > size - offset {
                return Err(AppError::ScheduledTaskInvalid);
            }
            hash.update(&bytes);
            file.write_all(&bytes)
                .await
                .map_err(|_| AppError::FilesystemRequestFailed)?;
            offset += bytes.len() as i64;
        }
        // 块摘要只证明单块一致；完整摘要还核对本轮确实恢复了原封存的全部字节。
        if crate::encoding::encode_lower_hex(hash.finalize()) != digest {
            return Err(AppError::ScheduledTaskInvalid);
        }
        Ok(())
    }
    .await;
    // 错误 / 取消也等待已经提交的文件写入结束，避免 Windows 清理与后台写入竞争。
    file.flush()
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    result
}

pub async fn stage(
    directory: &Path,
    catalog: &LocalCatalog,
    schedule: &str,
    project: &str,
    attachment: &Value,
    cancel: &CancellationToken,
) -> Result<Value, AppError> {
    check_cancelled(cancel)?;
    let id = attachment["id"]
        .as_str()
        .ok_or(AppError::FilesystemRequestFailed)?;
    // 只接受当前项目已导入的副本，不能把前端路径直接作为文件读取权限。
    let path = workspace::validate_attachment(directory, project, id).await?;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let size = file
        .metadata()
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?
        .len();
    if attachment["size"].as_u64() != Some(size) {
        return Err(AppError::FilesystemRequestFailed);
    }
    let key = json!({"source":SOURCE,"scheduleId":schedule,"projectId":project,"token":uuid::Uuid::new_v4().to_string()});
    let mut metadata = attachment.clone();
    metadata["id"] = json!(uuid::Uuid::new_v4().to_string());
    let result = async {
        check_cancelled(cancel)?;
        let mut input = key.clone();
        input["attachment"] = metadata;
        catalog.call("acp.resource.begin", input).await?;
        let mut offset = 0;
        let mut buffer = vec![0; 262144];
        loop {
            check_cancelled(cancel)?;
            let read = tokio::select! {
                _ = cancel.cancelled() => return Err(AppError::RequestCancelled),
                read = file.read(&mut buffer) => read.map_err(|_| AppError::FilesystemRequestFailed)?,
            };
            if read == 0 { break; }
            // 原始块经类型化端口传递；逐块等待数据库，堆内存不随文件长度增长。
            offset = catalog.append_plan_resource(key.clone(), offset, buffer[..read].to_vec()).await?;
        }
        check_cancelled(cancel)?;
        catalog.call("acp.resource.seal", key.clone()).await.map_err(AppError::from)
    }.await;
    if result.is_err() {
        // 原上传仍供草稿 / 重试使用，只回收本次独立暂存。进程中断残留由暂存 TTL 回收。
        catalog.call("acp.resource.abort", key).await?;
    }
    result
}

fn check_cancelled(cancel: &CancellationToken) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        Err(AppError::RequestCancelled)
    } else {
        Ok(())
    }
}

#[cfg(unix)]
#[tokio::test]
async fn replaced_attachment_directory_cannot_discard_another_tasks_plan() {
    let root = tempfile::tempdir().unwrap();
    let attachments = root.path().join("attachments");
    let first = attachments.join(task_scope("a"));
    let id = uuid::Uuid::new_v4();
    let plan = first.join(format!("acp-plan-{id}"));
    let unowned = first.join(format!("acp-plan-{}", id.simple()));
    std::fs::create_dir_all(&plan).unwrap();
    std::fs::create_dir(&unowned).unwrap();
    std::fs::write(first.join("queue.txt"), "keep").unwrap();
    std::os::unix::fs::symlink(&first, attachments.join(task_scope("b"))).unwrap();

    assert!(discard_task(root.path(), "b").await.is_err());
    assert!(plan.exists());
    discard_task(root.path(), "missing").await.unwrap();
    discard_task(root.path(), "a").await.unwrap();
    assert!(!plan.exists());
    assert!(unowned.exists());
    assert!(first.join("queue.txt").exists());
}
