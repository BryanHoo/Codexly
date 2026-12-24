use super::*;
use crate::agents::{Catalog, Restore, private_directory};
use std::io::Write;
use tempfile::NamedTempFile;
use uuid::Uuid;

fn validate(message: &Value) -> Option<&str> {
    let p = &message["params"];
    let input = &p["input"];
    let text = input["text"].as_str()?;
    if text.trim().is_empty()
        || serde_json::to_vec(text).ok()?.len() > 512 * 1024
        || !["skills", "files", "images", "textAttachments"]
            .iter()
            .all(|k| input[*k].as_array().is_some_and(Vec::is_empty))
        || input
            .get("directories")
            .is_some_and(|v| v.as_array().is_none_or(|a| !a.is_empty()))
        || input.as_object()?.len() != 5 + usize::from(input.get("directories").is_some())
    {
        return None;
    }
    if message["method"] == "turn.start" {
        let o = &p["options"];
        if p.as_object()?.len() != 3
            || o.as_object()?.len() != 5
            || o["model"].as_str()?.is_empty()
            || o["reasoningEffort"] != ""
            || !matches!(
                o["sandboxMode"].as_str()?,
                "read-only" | "workspace-write" | "danger-full-access"
            )
            || !matches!(
                o["approvalPolicy"].as_str()?,
                "untrusted" | "on-request" | "never"
            )
            || !matches!(o["approvalsReviewer"].as_str()?, "user" | "auto_review")
        {
            return None;
        }
    } else if p.as_object()?.len() != 2 + usize::from(p.get("idempotencyKey").is_some())
        || p.get("idempotencyKey").is_some_and(|k| {
            k.as_str()
                .is_none_or(|s| s.trim().is_empty() || s.encode_utf16().count() > 128)
        })
    {
        return None;
    }
    Some(text)
}

fn publish(dir: &Path, head: &Value) -> Option<()> {
    let mut temp = NamedTempFile::new_in(dir).ok()?;
    serde_json::to_writer(&mut temp, head).ok()?;
    temp.as_file().sync_all().ok()?;
    temp.persist(dir.join("current")).ok()?;
    Some(())
}

// 在持有历史写锁时确认已提交边界。上次中断或回放留下的缺口不能被新回合掩盖。
fn prepare(dir: &Path, key: &str, task: &Value) -> Option<Value> {
    let mut head = read_head(dir)?;
    if head.is_null() {
        let generation = Uuid::new_v4().to_string();
        NamedTempFile::new_in(dir)
            .ok()?
            .persist_noclobber(dir.join(format!("{generation}.jsonl")))
            .ok()?;
        head = json!({"generation":generation,"end":0,"recent":[]});
    } else {
        let updated = task["updatedAt"]
            .as_f64()
            .filter(|_| task["provider"] == "codex");
        if needs_replay(dir, &head, updated) {
            return None;
        }
        let (turns, _) = disk(dir, key, None)?;
        if head.get("recent").is_none() {
            head["recent"] = Value::Array(
                turns
                    .iter()
                    .map(|t| Some(json!({"id":t["id"],"digest":replay::digest::digest(t)?})))
                    .collect::<Option<_>>()?,
            );
        }
    }
    head["turnPending"] = json!(true);
    publish(dir, &head)?;
    Some(head)
}

fn append(dir: &Path, mut head: Value, turn: &Value) -> Option<()> {
    if read_head(dir)? != head {
        return None;
    }
    let (generation, end) = pointer(&head)?;
    let path = dir.join(format!("{generation}.jsonl"));
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() < end {
        return None;
    }
    let fingerprint = replay::align::fingerprint(turn)?;
    let mut data =
        serde_json::to_vec(&json!({"version":2,"turn":turn,"replayFingerprint":fingerprint}))
            .ok()?;
    data.push(b'\n');
    if data.len() > TURN || end + data.len() as u64 > SAFE {
        return None;
    }
    // 未提交的半行可以截去。先同步正文，再原子发布新偏移、回执和待补标记。
    let mut file = File::options().write(true).open(path).ok()?;
    if meta.len() > end {
        file.set_len(end).ok()?;
    }
    file.seek(SeekFrom::Start(end)).ok()?;
    file.write_all(&data).ok()?;
    file.sync_all().ok()?;
    let recent = head["recent"].as_array_mut()?;
    if recent.len() == COUNT {
        recent.remove(0);
    }
    recent.push(json!({"id":turn["id"],"digest":replay::digest::digest(turn)?}));
    head["end"] = json!(end + data.len() as u64);
    head["turnPending"] = json!(false);
    if head["forkPending"] == true {
        head["forkPending"] = json!(false);
    }
    if turn["status"] == "failed" {
        head["incomplete"] = json!(true);
    }
    publish(dir, &head)
}

struct Events<'a> {
    host: &'a Host,
    project: &'a Value,
    task: &'a str,
    id: String,
}

impl Events<'_> {
    fn emit(&self, kind: &str, item: Option<&Value>, payload: Value) -> Option<()> {
        let mut event = json!({"type":kind,"taskId":self.task,"turnId":self.id,"payload":payload});
        if let Some(id) = item {
            event["itemId"] = id.clone();
        }
        self.host
            .send(json!({"projectId":self.project,"event":event}))
            .ok()
    }

    fn update(&self, items: &mut replay::items::Items, u: &Value) -> Option<()> {
        let kind = match u["sessionUpdate"].as_str()? {
            "agent_message_chunk" => "assistant",
            "agent_thought_chunk" => "thought",
            "user_message_chunk"
            | "available_commands_update"
            | "config_option_update"
            | "current_mode_update"
            | "usage_update"
            | "session_info_update" => return Some(()),
            _ => return None,
        };
        if u["content"]["type"] != "text" {
            return None;
        }
        let (key, initial, delta) = items.stream(
            kind,
            u["messageId"].as_str(),
            u["content"]["text"].as_str()?,
        )?;
        let id = Value::String(key);
        if let Some(item) = initial {
            self.emit("item.started", Some(&id), json!({"item":item}))?;
        }
        if delta.is_empty() {
            return Some(());
        }
        if kind == "thought" {
            self.emit(
                "reasoning.delta",
                Some(&id),
                json!({"delta":delta,"field":"summary"}),
            )
        } else {
            self.emit("message.delta", Some(&id), json!({"delta":delta}))
        }
    }
}

pub(in crate::task) async fn start(
    host: &Host,
    view: &mut views::View,
    message: &Value,
    cancel: &CancellationToken,
) -> Option<Value> {
    let text = validate(message)?;
    let scope = &message["scope"];
    let id = message["params"]["taskId"].as_str()?;
    let mut task = metadata(host, scope, id, cancel).await?;
    if task["status"] != "idle"
        || task["archived"] != false
        || scope["runtimeWorkspaceRoots"].as_array()?.len() != 1
    {
        return None;
    }
    let cwd = authorized_directory(host, scope, Some(absolute(&task["cwd"])?)).await?;
    let (key, dir, held) = acquire(host, view, id).await?;
    if !held
        || !matches!(tokio::fs::symlink_metadata(dir.join("cache-evicted")).await,Err(e) if e.kind()==io::ErrorKind::NotFound)
    {
        return None;
    }
    private_directory(dir.parent()?).await.ok()?;
    if private_directory(&dir).await.ok()? != dir
        || metadata(host, scope, id, cancel).await? != task
    {
        return None;
    }
    // 首次创建或 pending 恢复通过短连接完成。仅初始化成功后才在常驻连接发送一次。
    let mut retried = false;
    let options = loop {
        let restore = Restore::Config {
            change: None,
            state: false,
            slot: Some(&mut view.live),
        };
        let options = host
            .agents
            .restore_session(host, &task, &key, &cwd, cancel, restore)
            .await
            .ok()?;
        if view.live.is_some() {
            break options;
        }
        if retried {
            return None;
        }
        retried = true;
        let current = metadata(host, scope, id, cancel).await?;
        if task["sessionId"].is_null() {
            task["sessionId"] = current["sessionId"].clone();
        }
        if task != current {
            return None;
        }
    };
    let live = view.live.as_mut()?;
    if let Some(model) = message["params"]["options"].get("model")
        && !options.as_array()?.iter().any(|o| {
            (o["category"] == "model" || o["id"] == "model") && o["currentValue"] == *model
        })
    {
        return None;
    }
    let lock = format!("history:{}", project_path(&dir));
    let owner = Catalog::claim(host, &lock).await.ok()??;
    let events = Events {
        host,
        project: &scope["id"],
        task: id,
        id: Uuid::new_v4().to_string(),
    };
    let mut submitted = false;
    let mut active = false;
    let result = async {
        if cancel.is_cancelled() || metadata(host,scope,id,cancel).await?!=task {
            return None;
        }
        let patch=|status:&str|json!({
            "id":id,"sessionId":task["sessionId"],"status":status,
            "updatedAt":jiff::Timestamp::now().as_second() as f64
        });
        let path=dir.clone();
        let name=key.clone();
        let prior=task.clone();
        let mut head=tokio::task::spawn_blocking(move||prepare(&path,&name,&prior)).await.ok()??;
        let running=host.call("task.patch",patch("active")).await;
        active=running.is_some();
        let prepared=match running {
            Some(row)=>live.prepare_prompt(host,&key,&row,&options,cancel).await.is_ok(),
            None=>false,
        };
        if !prepared || cancel.is_cancelled(){
            // 未发送时撤销本次待补标记，保留已确认的历史字节和原生绑定。
            let path=dir.clone();
            tokio::task::spawn_blocking(move||{
                if read_head(&path)?!=head{return None;}
                head["turnPending"]=json!(false);
                publish(&path,&head)
            }).await.ok()??;
            return None;
        }
        let user=json!({
            "type":"message","role":"user","id":format!("acp:message:user:{}",Uuid::new_v4()),"text":text
        });
        let mut turn=json!({
            "id":events.id,"status":"running","startedAt":jiff::Timestamp::now().to_string(),
            "completedAt":null,"error":null,"items":[user]
        });
        events.emit("item.started",Some(&user["id"]),json!({"item":user}))?;
        events.emit("turn.started",None,json!({"turn":turn}))?;
        host.submitted(message["id"].as_i64()?,&turn).ok()?;
        submitted=true;
        let (tx,mut rx)=tokio::sync::mpsc::channel(1);
        let mut items=replay::items::Items::default();
        let mut valid=true;
        // 提交后取消等待不等于撤回发送。消费完所有已接收通知才允许提交终态。
        let consume=async {
            while let Some(update)=rx.recv().await {
                if valid {valid=events.update(&mut items,&update).is_some();}
            }
        };
        let (response,())=tokio::join!(live.prompt(text.to_owned(),tx),consume);
        turn["completedAt"]=json!(jiff::Timestamp::now().to_string());
        if let Ok(reason)=response && valid {
            let status=if reason=="end_turn"||reason=="refusal"{"completed"}else{"interrupted"};
            turn["status"]=json!(status);
            turn["stopReason"]=reason;
        }else{
            turn["status"]=json!("failed");
            turn["error"]=json!("Agent 回合未能完整执行");
        }
        turn["items"].as_array_mut()?.extend(items.finish());
        for item in turn["items"].as_array()? {
            events.emit("item.completed",Some(&item["id"]),json!({"item":item}))?;
        }
        let saved=tokio::task::spawn_blocking(move||{
            append(&dir,head,&turn)?;
            Some(turn)
        }).await.ok()??;
        host.call("task.patch",patch("idle")).await?;
        active=false;
        events.emit("turn.completed",None,json!({"turn":saved}))
    }.await;
    if active {
        host.call(
            "task.patch",
            json!({"id":id,"status":"idle","sessionId":task["sessionId"]}),
        )
        .await;
    }
    Catalog::release(host, &lock, &owner).await.ok();
    if submitted && result.is_none() {
        events.emit("provider.error",None,json!({"code":"internal_error","message":"回合保存失败，请重新加载任务","willRetry":false}));
    }
    submitted.then_some(Value::Null)
}
