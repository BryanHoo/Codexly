use super::*;
use crate::agents::{Catalog, Restore};
use codexly_service::local_catalog::sidebar::map_task;
use std::{
    collections::VecDeque,
    io::{BufRead, Write},
};
use tempfile::TempDir;
use uuid::Uuid;

fn fork_id(source: &str, p: &Value) -> Option<String> {
    // 与共享 Provider 的 JSON 数组及固定 UUID 位完全一致，跨端重试命中同一任务。
    let identity = json!([
        "acp-task-fork",
        source,
        p["idempotencyKey"],
        p["lastTurnId"],
        p["lastItemId"]
    ]);
    let hash = Sha256::digest(serde_json::to_vec(&identity).ok()?);
    let mut id: [u8; 16] = hash[..16].try_into().ok()?;
    id[6] = 0x50 | (id[6] & 15);
    id[8] = 0x80 | (id[8] & 15);
    Some(Uuid::from_bytes(id).to_string())
}

fn cut(body: &mut Value, last: Option<&str>) -> Option<bool> {
    if body["status"] != "completed"
        || !matches!(body.get("acpBackground"), None | Some(Value::Bool(false)))
    {
        return None;
    }
    let items = body.get_mut("items")?.as_array_mut()?;
    let index = items.iter().rposition(|item| {
        item["type"] == "message"
            && item["role"] == "assistant"
            && item["id"].as_str().is_some_and(|id| {
                !id.starts_with("acp:child:")
                    && !id.starts_with("acp:delegation:")
                    && last.is_none_or(|v| id == v)
            })
    })?;
    if index + 1 == items.len() {
        return Some(true);
    }
    items.truncate(index + 1);
    // 同回合内被裁掉的工具、结束原因和计时不能泄露到分支。
    if let Some(mut timings) = body.as_object_mut()?.shift_remove("itemTimings") {
        let ids: std::collections::HashSet<_> = body["items"]
            .as_array()?
            .iter()
            .filter_map(|v| v["id"].as_str())
            .collect();
        timings
            .as_object_mut()?
            .retain(|id, _| ids.contains(id.as_str()));
        body["itemTimings"] = timings;
    }
    body.as_object_mut()?.shift_remove("stopReason");
    Some(false)
}

pub(super) fn native_reply(body: &Value) -> Option<&str> {
    let item = body["items"].as_array()?.last()?;
    if item["type"] != "message" || item["role"] != "assistant" {
        return None;
    }
    item["id"]
        .as_str()?
        .strip_prefix("acp:message:assistant:")
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 1024
                && !["local-", "segment-"].iter().any(|prefix| {
                    s.strip_prefix(prefix)
                        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                })
        })
}

struct Snapshot {
    stage: TempDir,
    head: Value,
    digest: String,
    point: Option<(String, bool)>,
}

fn copy_prefix(
    dir: &Path,
    key: &str,
    id: String,
    p: &Value,
    cancel: &CancellationToken,
) -> Option<Snapshot> {
    let prior = read_head(dir)?;
    let (old, end) = pointer(&prior)?;
    let last = match p["lastTurnId"].as_str() {
        Some(last) => last.to_owned(),
        None => disk(dir, key, None)?.0.last()?["id"].as_str()?.to_owned(),
    };
    let (file, len) = attachments::open(&dir.join(format!("{old}.jsonl")), usize::MAX)?;
    if (len as u64) < end {
        return None;
    }
    let mut input = io::BufReader::new(file).take(end);
    let stage = TempDir::new_in(dir.parent()?).ok()?;
    let mut pending = attachments::Pending::new(stage.path(), id);
    let generation = Uuid::new_v4().to_string();
    let mut out = io::BufWriter::new(
        File::create_new(stage.path().join(format!("{generation}.jsonl"))).ok()?,
    );
    let mut recent = VecDeque::new();
    let mut bytes = 0;
    let mut digest = Sha256::new();
    let mut line = Vec::new();
    // 逐行读取提交范围，完整回合保留原生指纹。裁剪后旧指纹不再代表这段正文。
    let point = loop {
        if cancel.is_cancelled() {
            return None;
        }
        line.clear();
        (&mut input)
            .take(TURN as u64)
            .read_until(b'\n', &mut line)
            .ok()?;
        let mut body = turn(line.strip_suffix(b"\n")?)?;
        let matched = body["id"] == last;
        let full = !matched || cut(&mut body, p["lastItemId"].as_str())?;
        if !full {
            line = serde_json::to_vec(&body).ok()?;
            line.push(b'\n');
            if line.len() > TURN {
                return None;
            }
        }
        for item in body["items"].as_array()? {
            for field in ["attachments", "outputAttachments"] {
                if let Some(files) = item.get(field) {
                    for file in files.as_array()? {
                        pending.inherit(dir, key, file)?;
                    }
                }
            }
        }
        out.write_all(&line).ok()?;
        digest.update(&line);
        bytes += line.len() as u64;
        if recent.len() == COUNT {
            recent.pop_front();
        }
        recent.push_back(json!({"id":body["id"],"digest":replay::digest::digest(&body)?}));
        if matched {
            if prior.get("forkPrefix").is_some() {
                return None;
            }
            if full && input.limit() == 0 {
                break None;
            }
            // 本地生成的消息序号会跨回合重复，不能作为原生分支身份。
            break Some((native_reply(&body)?.to_owned(), full));
        }
    };
    out.into_inner().ok()?.sync_all().ok()?;
    pending.publish(false)?.commit();
    let head = json!({"generation":generation,"end":bytes,"recent":recent,"turnPending":false});
    Some(Snapshot {
        stage,
        head,
        digest: encode_lower_hex(digest.finalize()),
        point,
    })
}

pub(in crate::task) async fn start(
    host: &Host,
    view: &mut views::View,
    scope: &Value,
    p: &Value,
    source: &str,
    cancel: &CancellationToken,
) -> Option<Value> {
    codexly_service::acp_task_management::validate("task.fork", p).ok()?;
    let task = metadata(host, scope, source, cancel).await?;
    let id = fork_id(source, p)?;
    let lock = format!("acp:task-fork:{id}");
    let owner = Catalog::claim(host, &lock).await.ok()??;
    let result = create(host, view, scope, p, &task, &id, cancel).await;

    Catalog::release(host, &lock, &owner).await.ok()?;
    let saved = result?;
    if saved["id"] != id
        || saved["provider"] != task["provider"]
        || saved["projectId"] != task["projectId"]
    {
        return None;
    }
    let mut response = json!(map_task(&saved).ok()?);
    response["engine"] = saved["provider"].clone();
    Some(json!({"task":response}))
}

async fn create(
    host: &Host,
    view: &mut views::View,
    scope: &Value,
    p: &Value,
    task: &Value,
    id: &str,
    cancel: &CancellationToken,
) -> Option<Value> {
    let source = task["id"].as_str()?;
    let cwd = authorized_directory(host, scope, Some(absolute(&task["cwd"])?)).await?;
    let existing = host.call("task.read", json!({"id":id})).await?;
    if !existing.is_null() {
        return Some(existing);
    }
    if view.running.is_some()
        || view
            .live
            .as_ref()
            .is_some_and(|live| live.background.busy())
        || task["status"] != "idle"
        || scope["runtimeWorkspaceRoots"].as_array()?.len() != 1
    {
        return None;
    }
    let (key, dir, held) = acquire(host, view, source).await?;
    if !held || metadata(host, scope, source, cancel).await? != *task {
        return None;
    }
    let target = dir
        .parent()?
        .join(encode_lower_hex(Sha256::digest(id.as_bytes())));
    let binding = json!({"id":id,"source":source,"provider":task["provider"],"projectId":task["projectId"],"cwd":task["cwd"],"sessionId":task["sessionId"]});
    match tokio::fs::symlink_metadata(&target).await {
        Ok(meta) if meta.is_dir() => {
            let path = target.clone();
            let stop = cancel.clone();
            let (session, configuration) =
                tokio::task::spawn_blocking(move || recover(&path, &binding, &stop))
                    .await
                    .ok()??;
            if metadata(host, scope, source, cancel).await? != *task {
                return None;
            }
            return register(host, task, id, session, &target, configuration, None).await;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        _ => return None,
    }
    let codex = task["provider"] == "codex";
    let updated = codex.then_some(task["updatedAt"].as_f64()?);
    let path = dir.clone();
    let (prior, stale) = tokio::task::spawn_blocking(move || {
        let head = read_head(&path)?;
        let stale = needs_replay(&path, &head, updated) || head["end"] == 0;
        Some((head, stale))
    })
    .await
    .ok()??;
    if stale {
        task["sessionId"].as_str()?;
        view.close_session().await;
        replay::load(host, scope, task, &key, &dir, cancel, (prior, None)).await?;
    }
    let params = p.clone();
    let stop = cancel.clone();
    let child = id.to_owned();
    let source_key = key.clone();
    let snapshot =
        tokio::task::spawn_blocking(move || copy_prefix(&dir, &source_key, child, &params, &stop))
            .await
            .ok()??;
    if metadata(host, scope, source, cancel).await? != *task {
        return None;
    }
    task["sessionId"].as_str()?;
    if snapshot.point.is_some() {
        view.close_session().await;
    }
    let mut live = None;
    let (session, configuration) = host
        .agents
        .restore_session(
            host,
            task,
            &key,
            &cwd,
            cancel,
            Restore::Fork {
                point: snapshot.point,
                child: id,
                dir: &target,
                slot: &mut live,
            },
        )
        .await
        .ok()?;
    // 正文、头和待登记信息一起可见。仅目录确认成功后才清除待登记信息。
    let receipt = json!({"binding":binding,"sessionId":session,"configuration":configuration,"head":snapshot.head,"digest":snapshot.digest});
    let path = target.clone();
    tokio::task::spawn_blocking(move || {
        cache::preserve_inputs(snapshot.stage.path())?;
        turn::publish(snapshot.stage.path(), &snapshot.head)?;
        attachments::write(
            snapshot.stage.path(),
            PENDING,
            &serde_json::to_vec(&receipt).ok()?,
        )?;
        fs::rename(snapshot.stage.path(), path).ok()
    })
    .await
    .ok()??;
    // 目录一旦可见，另一个读取请求就可能尝试恢复子会话。先锁住新任务，登记成功后再交接。
    let child = host.views.fork_target(scope["id"].as_str()?, id);
    let mut child = child.lock().await;
    let saved = register(
        host,
        task,
        id,
        session,
        &target,
        configuration,
        live.as_mut(),
    )
    .await?;
    host.views.bind_fork(&mut child, live?);
    Some(saved)
}

const PENDING: &str = "fork-publication.json";

fn recover(
    dir: &Path,
    binding: &Value,
    cancel: &CancellationToken,
) -> Option<(Value, Option<Value>)> {
    // 旧目录、绑定变化或副本受损均不能覆盖，也不能再次向 Agent 发起 fork。
    let mut receipt: Value =
        serde_json::from_slice(&attachments::read(&dir.join(PENDING), TURN)?).ok()?;
    let head = read_head(dir)?;
    if receipt["binding"] != *binding || receipt["head"] != head {
        return None;
    }
    let session = receipt.get_mut("sessionId")?.take();
    if session.as_str()?.trim().is_empty()
        || session.as_str()?.len() > 1024
        || session == binding["sessionId"]
        || head.get("forkPrefix").is_some()
    {
        return None;
    }
    let (generation, end) = pointer(&head)?;
    let (mut file, size) = attachments::open(&dir.join(format!("{generation}.jsonl")), usize::MAX)?;
    if size as u64 != end || size == 0 {
        return None;
    }
    let mut digest = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        if cancel.is_cancelled() {
            return None;
        }
        let n = file.read(&mut buffer).ok()?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
    }
    let configuration = receipt
        .get_mut("configuration")
        .filter(|v| !v.is_null())
        .map(Value::take);
    (receipt["digest"] == encode_lower_hex(digest.finalize())).then_some((session, configuration))
}

async fn register(
    host: &Host,
    task: &Value,
    id: &str,
    session: Value,
    target: &Path,
    configuration: Option<Value>,
    live: Option<&mut crate::agents::Live>,
) -> Option<Value> {
    let mut remaining = 196;
    let mut title: String = map_task(task)
        .ok()?
        .title
        .chars()
        .take_while(|ch| {
            remaining -= ch.len_utf16() as i32;
            remaining >= 0
        })
        .collect();
    title.push_str(" 的复制");
    let child = json!({
        "id":id,"title":title,"provider":task["provider"],"projectId":task["projectId"],
        "cwd":task["cwd"],"sessionId":session,"status":"idle","pinned":false,"archived":false,
        "updatedAt":jiff::Timestamp::now().as_second()
    });
    if let Some(configuration) = configuration {
        let key = target.file_name()?.to_str()?;
        let record = crate::agents::save_fork_configuration(host, key, &child, configuration)
            .await
            .ok()?;
        if let Some(live) = live {
            live.bind(session.as_str()?, record);
        }
    }
    let saved = host.call("task.put", child).await?;
    if saved["id"] != id
        || saved["sessionId"] != session
        || saved["cwd"] != task["cwd"]
        || saved["provider"] != task["provider"]
        || saved["projectId"] != task["projectId"]
    {
        return None;
    }
    let _ = tokio::fs::remove_file(target.join(PENDING)).await;
    Some(saved)
}
