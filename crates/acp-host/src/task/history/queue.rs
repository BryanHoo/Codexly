use super::*;
mod delivery;
pub(super) mod media;
use attachments::{folder, reference};
pub(super) use delivery::Delivery;
pub(in crate::task) use delivery::run;
use std::collections::{HashMap, HashSet};

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

// 旧文件和目录回执都不可信。先核对整批归属和输入，避免把错误数据固化为已迁移状态。
fn records(value: &Value, project: &str, task: &str) -> Option<bool> {
    let mut has_legacy = false;
    let rows = value.as_array().filter(|r| r.len() <= 128)?;
    let mut ids = HashSet::new();
    let mut messages = HashSet::new();
    for row in rows {
        let input = &row["input"];
        let text = input["text"].as_str()?;
        let files = input["attachments"].as_array()?;
        let skills = input["skills"].as_array()?;
        if row["projectId"] != project
            || row["taskId"] != task
            || !ids.insert(nonempty(&row["id"])?)
            || !messages.insert(nonempty(&row["clientUserMessageId"])?)
            || !matches!(row["status"].as_str()?, "queued" | "editing")
            || row.get("revision").is_some_and(|v| {
                v.as_u64()
                    .is_none_or(|n| !(1..=9_007_199_254_740_991).contains(&n))
            })
            || input.as_object()?.len() != 4
            || input["type"] != "prompt"
            || text.chars().count() > 100_000
            || (text.is_empty() && files.is_empty() && skills.is_empty())
        {
            return None;
        }
        for file in files {
            has_legacy |= legacy(nonempty(&file["id"])?);
            if file.as_object()?.len() != 1 {
                return None;
            }
        }
        for skill in skills {
            nonempty(&skill["id"])?;
            nonempty(&skill["name"])?;
            if skill.as_object()?.len() != 2 {
                return None;
            }
        }
        if let Some(execution) = row.get("execution") {
            match execution["state"].as_str()? {
                "starting" => (),
                "started" => {
                    let turn = &execution["turn"];
                    nonempty(&turn["id"])?;
                    for item in turn["items"].as_array()? {
                        nonempty(&item["id"])?;
                        if !matches!(
                            item["type"].as_str()?,
                            "message"
                                | "reasoning"
                                | "command"
                                | "file_change"
                                | "tool"
                                | "plan"
                                | "activity"
                                | "compaction"
                                | "acp_subagent"
                                | "approval_review"
                                | "review"
                                | "runtime_status"
                        ) {
                            return None;
                        }
                    }
                    if !matches!(
                        turn["status"].as_str()?,
                        "running" | "completed" | "failed" | "interrupted"
                    ) {
                        return None;
                    }
                    for field in ["startedAt", "completedAt", "error"] {
                        let v = turn.get(field)?;
                        if !v.is_null() {
                            let s = v.as_str()?;
                            if field != "error" {
                                s.parse::<jiff::Timestamp>().ok()?;
                            }
                        }
                    }
                }
                _ => return None,
            }
        }
    }
    Some(has_legacy)
}

fn desktop(root: &Path, key: &str) -> Option<Value> {
    let dir = root.join("queues");
    let file = dir.join(key);
    for path in [&dir, &file] {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Some(json!([])),
            Ok(meta) if path == &dir && meta.is_dir() || path == &file && meta.is_file() => (),
            _ => return None,
        }
    }
    serde_json::from_slice(&attachments::read(&file, 2 * 1024 * 1024)?).ok()
}

pub(super) fn legacy(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

fn attachment(root: &Path, key: &str, id: &str, old: &HashMap<&str, &Value>) -> Option<Value> {
    let mut item = if legacy(id) {
        let Some(item) = old.get(id) else {
            // 旧上传正文已丢失时仍展示可移除的占位，不返回目录提供的本机路径。
            return Some(
                json!({"id":id,"name":"附件已失效，请重新添加","size":0,"kind":"file","mediaType":"application/octet-stream"}),
            );
        };
        (*item).clone()
    } else {
        let (base, stored) = media::location(root, key, id)?;
        reference(&base, key, stored)?["attachment"].take()
    };
    if !matches!(
        item["kind"].as_str()?,
        "directory" | "file" | "image" | "text"
    ) || !(1..=512 * 1024 * 1024).contains(&item["size"].as_u64()?)
        || nonempty(&item["name"])?.chars().count() > 255
        || nonempty(&item["mediaType"])?.chars().count() > 255
        || item.as_object()?.len()
            != 5 + usize::from(item.get("continuationSourceTaskId").is_some())
        || item
            .get("continuationSourceTaskId")
            .is_some_and(|v| !nonempty(v).is_some_and(|s| s.chars().count() <= 256))
    {
        return None;
    }
    item["id"] = json!(id);
    Some(item)
}

fn page(root: &Path, key: &str, mut rows: Value, files: Value) -> Option<Value> {
    let mut old = HashMap::new();
    for file in files.as_array()? {
        let item = &file["attachment"];
        old.insert(nonempty(&item["id"])?, item);
    }
    let mut budget = PAGE;
    for row in rows.as_array_mut()? {
        let mut input = row["input"].take();
        for file in input["attachments"].as_array_mut()? {
            *file = attachment(root, key, file["id"].as_str()?, &old)?;
            budget = budget.checked_sub(serde_json::to_vec(file).ok()?.len())?;
        }
        let mut public = json!({"revision":row["revision"].as_u64().unwrap_or(1)});
        for field in ["id", "clientUserMessageId", "status"] {
            public[field] = row[field].take();
        }
        for field in ["text", "skills", "attachments"] {
            public[field] = input[field].take();
        }
        *row = public;
    }
    Some(rows)
}

async fn load(
    host: &Host,
    list: &Value,
    root: &Path,
    key: &str,
    cancel: &CancellationToken,
) -> Option<(Value, bool)> {
    let project = list["projectId"].as_str()?;
    let id = list["taskId"].as_str()?;
    let mut rows = host.call("acp.queue", list.clone()).await?;
    if let Some(web) = rows.get("legacy") {
        records(web, project, id)?;
        let path = root.to_owned();
        let name = key.to_owned();
        let local = tokio::task::spawn_blocking(move || desktop(&path, &name))
            .await
            .ok()??;
        records(&local, project, id)?;
        if cancel.is_cancelled() {
            return None;
        }
        // 目录在写事务内重新检查 Web 快照并合并桌面记录。空列表也必须写入导入标记。
        host.call(
            "acp.queue",
            json!({"projectId":project,"taskId":id,"action":"import","web":web,"desktop":local}),
        )
        .await?;
        rows = host.call("acp.queue", list.clone()).await?;
    }
    let has_legacy = records(&rows, project, id)?;
    Some((rows, has_legacy))
}

pub(in crate::task) async fn request(
    host: &Host,
    method: &str,
    scope: &Value,
    p: &Value,
    id: &str,
    cancel: &CancellationToken,
) -> Option<Value> {
    let project = scope["id"].as_str()?;
    let task = metadata(host, scope, id, cancel).await?;
    let root = host.agents.history_dir()?.parent()?.to_owned();
    let key = encode_lower_hex(Sha256::digest(id.as_bytes()));
    let list = json!({"projectId":project,"taskId":id,"action":"list"});
    let (mut rows, mut has_legacy) = load(host, &list, &root, &key, cancel).await?;
    let mut reply = json!({});
    let mut changed_id = None;
    let mut change = list.clone();
    change["action"] = json!("reorder");
    if let Some(expected) = p.get("expectedRevision")
        && matches!(method, "queue.update" | "queue.delete")
    {
        let current = rows
            .as_array()?
            .iter()
            .find(|r| r["id"] == p["queuedSubmissionId"]);
        if current.is_none_or(|r| {
            r["revision"].as_u64().unwrap_or(1) != expected.as_u64().unwrap_or_default()
        }) {
            return Some(json!({"queueConflict":true}));
        }
        change["expectedRevision"] = expected.clone();
    }
    let write = match method {
        "queue.list" | "queue.start" => false,
        "queue.add" | "queue.update" => {
            let input = &p["input"];
            let retained = if method == "queue.update" {
                p.get("retainedAttachmentIds")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len)
            } else {
                0
            };
            let text = turn::validate_input(input, retained)?;
            if text.chars().count() > 100_000 {
                return None;
            }
            let mut stored = json!({"text":text,"type":"prompt","attachments":[],"skills":[]});
            if method == "queue.add" {
                change["action"] = json!("add");
                // 后台用公开上传 ID 计算指纹，避免重启后本机路径和暂存批次影响请求身份。
                change["fingerprint"] = p.get("messageFingerprint").cloned().unwrap_or_else(|| {
                    let mut input = input.clone();
                    input.sort_all_objects();
                    json!(encode_lower_hex(Sha256::digest(input.to_string())))
                });
                change["record"] = json!({"id":uuid::Uuid::new_v4().to_string(),"projectId":project,"taskId":id,"clientUserMessageId":nonempty(&p["clientUserMessageId"])?,"status":"queued","input":stored});
            } else {
                let target = nonempty(&p["queuedSubmissionId"])?;
                let row = rows.as_array()?.iter().find(|r| r["id"] == target)?;
                if row.get("execution").is_some()
                    || !matches!(p["status"].as_str()?, "queued" | "editing")
                {
                    return None;
                }
                if let Some(retained) = p.get("retainedAttachmentIds") {
                    let mut owned: HashSet<_> = row["input"]["attachments"]
                        .as_array()?
                        .iter()
                        .filter_map(|a| a["id"].as_str())
                        .collect();
                    for file in retained.as_array()? {
                        if !owned.remove(file.as_str()?) {
                            return None;
                        }
                        stored["attachments"]
                            .as_array_mut()?
                            .push(json!({"id":file}));
                    }
                }
                change["action"] = json!("update");
                change["id"] = json!(target);
                change["input"] = stored;
                change["status"] = p["status"].clone();
                change["expectedInput"] = row["input"].clone();
            }
            true
        }
        "queue.delete" => {
            change["action"] = json!("delete");
            change["id"] = json!(nonempty(&p["queuedSubmissionId"])?);
            true
        }
        "queue.move" => {
            let target = nonempty(&p["queuedSubmissionId"])?;
            let offset = match p["offset"].as_i64()? {
                -1 => -1,
                1 => 1,
                _ => return None,
            };
            let mut ids: Vec<_> = rows.as_array()?.iter().map(|r| &r["id"]).collect();
            let pair = ids
                .iter()
                .position(|v| *v == target)
                .and_then(|i| Some((i, i.checked_add_signed(offset)?)))
                .filter(|(_, j)| *j < ids.len());
            if let Some((i, j)) = pair {
                change["expectedIds"] = json!(ids);
                ids.swap(i, j);
                change["ids"] = json!(ids);
            }
            reply["moved"] = json!(pair.is_some());
            pair.is_some()
        }
        "queue.reorder" => {
            let ids = p["queuedSubmissionIds"].as_array()?;
            if let Some(expected) = p.get("expectedIds") {
                if expected
                    .as_array()?
                    .iter()
                    .ne(rows.as_array()?.iter().map(|r| &r["id"]))
                {
                    return Some(json!({"queueConflict":true}));
                }
                change["expectedIds"] = expected.clone();
            }
            if ids.len() != rows.as_array()?.len() {
                return None;
            }
            let mut remaining: HashSet<_> = rows
                .as_array()?
                .iter()
                .filter_map(|r| r["id"].as_str())
                .collect();
            for item in ids {
                if !remaining.remove(item.as_str()?) {
                    return None;
                }
            }
            change["ids"] = json!(ids);
            reply["status"] = json!("reordered");
            true
        }
        _ => return None,
    };
    if cancel.is_cancelled() {
        return None;
    }
    if write {
        let input = &p["input"];
        let allocate = matches!(method, "queue.add" | "queue.update")
            && (input::valid_media(input)? != 0
                || !input["textAttachments"].as_array()?.is_empty());
        if allocate {
            let batch = host
                .call(
                    "acp.queue",
                    json!({"action":"allocate","projectId":project,"taskId":id}),
                )
                .await?;
            let path = root.clone();
            let name = key.clone();
            let task = id.to_owned();
            let input = input.clone();
            let files = tokio::task::spawn_blocking(move || {
                media::stage(&path, &name, &task, batch.as_str()?, &input)
            })
            .await
            .ok()
            .flatten();
            if cancel.is_cancelled() || files.is_none() {
                reconcile(host, &scope["id"], id).await;
                return None;
            }
            let stored = if method == "queue.add" {
                &mut change["record"]["input"]
            } else {
                &mut change["input"]
            };
            let files = files?;
            stored["attachments"]
                .as_array_mut()?
                .extend(files.iter().map(|file| json!({"id":file["id"]})));
            if method == "queue.add" {
                change["publicFiles"] = Value::Array(files);
            }
        }
        let result = host.call("acp.queue", change).await;
        if allocate || matches!(method, "queue.update" | "queue.delete") {
            reconcile(host, &scope["id"], id).await;
        }
        let result = result?;
        if result["queueConflict"] == true || result["messageConflict"] == true {
            return Some(result);
        }
        let changed = match method {
            "queue.add" if result.get("queueReplay").is_some() => {
                // 重试只返回第一次的回执和当前列表，不触发事件或下一条自动投递。
                reply["queueReplay"] = json!(true);
                reply["queuedSubmission"] = result["queueReplay"].clone();
                false
            }
            "queue.add" | "queue.update" => {
                changed_id = Some(nonempty(&result["id"])?.to_owned());
                true
            }
            "queue.delete" => {
                reply["deleted"] = json!(result.as_bool()?);
                result == true
            }
            _ => {
                result.as_null()?;
                true
            }
        };
        if changed {
            changed_event(host, &scope["id"], id, &task["provider"])?;
        }
        rows = host.call("acp.queue", list.clone()).await?;
        has_legacy = records(&rows, project, id)?;
    }
    let files = if has_legacy {
        let mut lookup = list;
        lookup["action"] = json!("legacyAttachments");
        host.call("acp.queue", lookup).await?
    } else {
        json!([])
    };
    let data = tokio::task::spawn_blocking(move || page(&root, &key, rows, files))
        .await
        .ok()??;
    if let Some(target) = changed_id {
        reply["queuedSubmission"] = data.as_array()?.iter().find(|r| r["id"] == target)?.clone();
    }
    if method == "queue.list" {
        reply["data"] = data;
    } else {
        reply["queue"]["data"] = data;
    }
    Some(reply)
}

fn changed_event(host: &Host, project: &Value, id: &str, provider: &Value) -> Option<()> {
    host.send(json!({"projectId":project,"event":{"type":"queue.changed","provider":provider,"taskId":id,"payload":{}}})).ok()
}

async fn reconcile(host: &Host, project: &Value, id: &str) {
    // 回收失败不撤销已经持久化的队列变更，后续写入会再次检查引用。
    if host
        .call(
            "acp.queue",
            json!({"projectId":project,"taskId":id,"action":"reconcile"}),
        )
        .await
        .is_none()
    {
        eprintln!("ACP_QUEUE_ATTACHMENT_CLEANUP_FAILED");
    }
}
