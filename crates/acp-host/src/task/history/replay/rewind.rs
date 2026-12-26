use super::*;
use crate::agents::Restore;
use std::io::BufRead;

struct Prefix {
    stage: Staged,
    user: Option<String>,
    after: Option<String>,
}

// 按提交边界逐行校验，只有确认读到最后一条才省略它。不能对页内记录或截断文件执行回退。
fn prefix(dir: &Path, task: &Value, expected: &str, cancel: &CancellationToken) -> Option<Prefix> {
    let prior = read_head(dir)?;
    let updated = task["updatedAt"]
        .as_f64()
        .filter(|_| task["provider"] == "codex");
    if needs_replay(dir, &prior, updated)
        || prior.get("forkPrefix").is_some()
        || prior["forkPending"] == true
        || prior["forkSnapshot"] == true
    {
        return None;
    }
    let (generation, end) = pointer(&prior)?;
    let (file, len) = attachments::open(&dir.join(format!("{generation}.jsonl")), usize::MAX)?;
    if len as u64 != end {
        return None;
    }
    let mut input = io::BufReader::new(file).take(end);
    let mut stage = Staged::new(dir, task["id"].as_str()?.into(), prior, None)?;
    let mut line = Vec::new();
    let mut after = None;
    while input.limit() > 0 && !cancel.is_cancelled() {
        line.clear();
        (&mut input)
            .take(TURN as u64)
            .read_until(b'\n', &mut line)
            .ok()?;
        let entry: Value = serde_json::from_slice(line.strip_suffix(b"\n")?).ok()?;
        if entry["version"] == 2 && !hex(entry["replayFingerprint"].as_str()?) {
            return None;
        }
        let body = align::body(&entry);
        let id = body["id"].as_str()?;
        body["items"].as_array()?;
        if input.limit() == 0 {
            if stage.count == 0
                || id != expected
                || !matches!(body.get("acpBackground"), None | Some(Value::Bool(false)))
            {
                return None;
            }
            let user = entry["acpMessageId"]
                .as_str()
                .filter(|_| entry["version"] == 2)
                .map(str::to_owned);
            if user.is_none() && after.is_none() {
                return None;
            }
            stage.data.as_file().sync_all().ok()?;
            return Some(Prefix { stage, user, after });
        }
        if id == expected {
            return None;
        }
        after = fork::native_reply(body).map(str::to_owned);
        stage.append(&entry)?;
    }
    None
}

pub(in crate::task) async fn start(
    host: &Host,
    view: &mut views::View,
    scope: &Value,
    p: &Value,
    id: &str,
    cancel: &CancellationToken,
) -> Option<Value> {
    let expected = p["expectedTurnId"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 512)?
        .to_owned();
    if p.as_object()?.len() != 2
        || view.running.is_some()
        || scope["runtimeWorkspaceRoots"].as_array()?.len() != 1
    {
        return None;
    }
    let task = metadata(host, scope, id, cancel).await?;
    if !view.live.as_ref()?.bound_to(&task)
        || task["status"] != "idle"
        || task["archived"] != false
        || task["sessionId"].as_str()?.is_empty()
    {
        return None;
    }
    let cwd = authorized_directory(host, scope, Some(absolute(&task["cwd"])?)).await?;
    let (key, dir, held) = acquire(host, view, id).await?;
    if !held || metadata(host, scope, id, cancel).await? != task {
        return None;
    }
    host.agents
        .restore_session(
            host,
            &task,
            &key,
            &cwd,
            cancel,
            Restore::Config {
                overrides: [None; 2],
                directories: None,
                change: None,
                state: false,
                slot: Some(&mut view.live),
            },
        )
        .await
        .ok()?;
    let live = view.live.as_ref().filter(|l| l.bound_to(&task))?;
    let _guard = live.background.writing.lock().await;
    if live.background.busy() {
        return None;
    }
    let lock = format!("history:{}", project_path(&dir));
    let owner = Catalog::claim(host, &lock).await.ok()??;
    let result = async {
        let path = dir.clone();
        let row = task.clone();
        let stop = cancel.clone();
        let target = expected.clone();
        let Prefix {
            mut stage,
            user,
            after,
        } = tokio::task::spawn_blocking(move || prefix(&path, &row, &expected, &stop))
            .await
            .ok()??;
        if metadata(host, scope, id, cancel).await? != task
            || live.background.busy()
            || cancel.is_cancelled()
        {
            return None;
        }
        // 发出不可逆请求前持久化不确定状态。崩溃、超时或缺失确认时，保留完整旧代并要求重放。
        let path = dir.clone();
        stage = tokio::task::spawn_blocking(move || {
            if read_head(&path)? != stage.prior {
                return None;
            }
            stage.prior["incomplete"] = json!(true);
            stage.prior["rewindPending"] = json!({"last":target});
            turn::publish(&path, &stage.prior)?;
            Some(stage)
        })
        .await
        .ok()??;
        let result = if cancel.is_cancelled() || live.background.busy() {
            Some(false)
        } else {
            live.rewind(user, after).await
        };
        tokio::task::spawn_blocking(move || match result? {
            true => {
                stage.publish(&dir, &CancellationToken::new())?;
                Some(json!({}))
            }
            false => {
                if read_head(&dir)? == stage.prior {
                    stage.prior.as_object_mut()?.shift_remove("incomplete");
                    stage.prior.as_object_mut()?.shift_remove("rewindPending");
                    turn::publish(&dir, &stage.prior)?;
                }
                None
            }
        })
        .await
        .ok()?
    }
    .await;
    Catalog::release(host, &lock, &owner).await.ok()?;
    result
}

pub(crate) async fn invalidate(host: &Host, dir: &Path, background: &Background, anchor: Value) {
    let _guard = background.writing.lock().await;
    let lock = format!("history:{}", project_path(dir));
    if let Ok(Some(owner)) = Catalog::claim(host, &lock).await {
        let dir = dir.to_owned();
        let _ = tokio::task::spawn_blocking(move || {
            let mut head = read_head(&dir)?;
            if !head.is_null() {
                if !anchor.is_null()
                    && !needs_replay(&dir, &head, None)
                    && head.get("forkPrefix").is_none()
                {
                    head["rewindPending"] = anchor;
                } else {
                    // 没有可核对的锚点也必须阻止续写。null 不授权回放裁剪任何旧回合。
                    head["rewindPending"] = Value::Null;
                }
                head["incomplete"] = json!(true);
                turn::publish(&dir, &head)?;
            }
            Some(())
        })
        .await;
        let _ = Catalog::release(host, &lock, &owner).await;
    }
}
