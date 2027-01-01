use super::*;
use codexly_service::local_catalog::sidebar::task_title;
use std::{fs, io};

impl View {
    pub(super) async fn manage(
        &mut self,
        host: &Host,
        method: &str,
        scope: &Value,
        p: &Value,
        id: &str,
        cancel: &CancellationToken,
    ) -> Option<Value> {
        codexly_service::acp_task_management::validate(method, p).ok()?;
        let task = metadata(host, scope, id, cancel).await?;
        let project = scope["id"].as_str()?;
        let patch = match method {
            "task.rename" => {
                let title = p["title"].as_str()?.trim();
                if task["title"] == title {
                    return Some(Value::Null);
                }
                // 在同一任务的视图锁内读取并比较，先拒绝过期编辑，再调用不可回滚的原生改名。
                // 既有客户端可省略原值，已写入相同标题的重试在上方直接确认。
                if let Some(expected) = p["expectedTitle"].as_str()
                    && task_title(&task).ok()? != expected
                {
                    return Some(json!({"titleConflict":true}));
                }
                let stored = if task["sessionId"].is_string() {
                    host.agents
                        .manage_session(
                            host,
                            &task,
                            crate::agents::SessionEdit::Rename(title),
                            cancel,
                        )
                        .await
                        .ok()?
                } else {
                    json!(title)
                };
                json!({"id":id,"title":stored})
            }
            "task.pin" => json!({"id":id,"pinned":p["pinned"]}),
            _ if self.running.is_some() => return None,
            "task.unarchive" => json!({"id":id,"archived":false}),
            _ if task["status"] == "active" => return None,
            "task.archive" => json!({"id":id,"archived":true,"status":"idle"}),
            "task.delete" => {
                let (key, dir, acquired) = history::acquire(host, self, id).await?;
                // 跨进程取得租约前，其他宿主可能已绑定新会话。只清理锁内复核过的任务。
                if !acquired {
                    return None;
                }
                let task = metadata(host, scope, id, cancel).await?;
                let mut removal = json!({"id":id,"hideNativeSession":true});
                if let Some(filter) = p.get("archivedFilter") {
                    removal["archivedFilter"] = filter.clone();
                }
                if task["status"] == "active" || host.call("task.remove", removal).await? != true {
                    return None;
                }
                self.failed = None;
                self.close_session().await;
                if !self.leases.is_empty() {
                    self.leases.clear();
                    host.views.retained.set(host.views.retained.get() - 1);
                }
                host.views.outputs.remove_task(project, id);
                // 目录事务已提交，文件清理失败也要通知两端，原生删除仅作后台尽力清理。
                let cleaned = tokio::task::spawn_blocking(move || clear(&dir, &key)).await;
                let sent = host.send(json!({
                    "projectId":project,
                    "event":{"provider":task["provider"],"type":"task.removed","taskId":id,"payload":{"reason":"deleted"}}
                }));
                if task["sessionId"].is_string() {
                    let _ = host.deletions.try_send(task);
                }
                sent.ok()?;
                cleaned.ok()??;
                return Some(Value::Null);
            }
            _ => return None,
        };
        let saved = host.call("task.patch", patch).await?;
        let (kind, payload) = match method {
            "task.archive" => ("task.removed", json!({"reason":"archived"})),
            "task.rename" => ("task.metadata_changed", json!({"title":saved["title"]})),
            _ => ("task.metadata_changed", json!({})),
        };
        host.send(json!({"projectId":project,"event":{"provider":task["provider"],"type":kind,"taskId":id,"payload":payload}}))
            .ok()?;
        if !matches!(method, "task.pin" | "task.unarchive") {
            return Some(Value::Null);
        }
        let title = task_title(&saved).ok()?;
        let updated =
            jiff::Timestamp::from_millisecond((saved["updatedAt"].as_f64()? * 1000.) as i64)
                .ok()?;
        Some(
            json!({"id":id,"projectId":project,"engine":saved["provider"],"workspacePath":saved["cwd"],"title":title,"pinned":saved["pinned"],"updatedAt":format!("{updated:.3}")}),
        )
    }
}

// 旧版上传附件按任务散列分散存储。逐层拒绝符号链接，不能跨出宿主数据目录。
fn clear(dir: &Path, key: &str) -> Option<()> {
    let base = dir.parent()?.parent()?;
    let mut ok = true;
    'paths: for path in [
        "history",
        "history/task-attachments/references",
        "history/task-attachments/blobs",
        "history/task-attachments/exports",
        "queue-attachments",
        "queues",
        "session-initialization",
    ] {
        let mut parent = base.to_owned();
        for part in path.split('/') {
            parent.push(part);
            match fs::symlink_metadata(&parent) {
                Ok(meta) if meta.is_dir() => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue 'paths,
                _ => {
                    ok = false;
                    continue 'paths;
                }
            }
        }
        let result = match path {
            "session-initialization" => fs::remove_file(parent.join(format!("{key}.json"))),
            "queues" => fs::remove_file(parent.join(key)),
            _ => fs::remove_dir_all(parent.join(key)),
        };
        if let Err(e) = result {
            ok &= e.kind() == io::ErrorKind::NotFound;
        }
    }
    ok.then_some(())
}
