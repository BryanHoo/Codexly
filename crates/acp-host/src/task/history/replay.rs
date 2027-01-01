pub(super) mod align;
mod archives;
pub(super) mod digest;
pub(super) mod items;
pub(super) mod legacy;
pub(super) mod media;
pub(super) mod overflow;
pub(in crate::task) mod rewind;
mod selective;
mod steering;
use super::*;
use crate::agents::{Catalog, ReplayEvent, private_directory};
pub(super) use selective::Repair;
use std::{collections::VecDeque, io::Write};
use tempfile::NamedTempFile;
use tokio::sync::mpsc;
use uuid::Uuid;

const PREFIX_ID: &str = "acp:history-prefix";

// 全局指令长度按 JS UTF-16 码元计。只有完整匹配应用包络时才剥离，残缺前缀仍是用户正文。
fn visible(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("<codexly-global-instructions length=\"")?;
    let (digits, body) = rest.split_once("\">\n")?;
    if digits.len() > 5 || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut length = digits.parse::<usize>().ok()?;
    if length > 65536 {
        return None;
    }
    for (index, ch) in body.char_indices() {
        if length == 0 {
            return body[index..].strip_prefix("\n</codexly-global-instructions>\n\n");
        }
        length = length.checked_sub(ch.len_utf16())?;
    }
    None
}

#[derive(Default)]
struct Turn {
    user_id: Option<String>,
    native: Option<Value>,
    user: String,
    media: media::Budget,
    user_files: Vec<(usize, &'static str, Value)>,
    items: items::Items,
    replied: bool,
    steering_count: usize,
}

impl Turn {
    fn append_user(&mut self, text: &str) -> Option<()> {
        if self.user.len() + text.len() > TURN {
            return None;
        }
        self.user.push_str(text);
        Some(())
    }

    fn start_reply(&mut self, number: usize) -> Option<()> {
        if !self.replied {
            let local = format!("local-{}", number * 2 - 1);
            let id = self.user_id.as_deref().unwrap_or(&local);
            // 只识别第一块媒体之前完整的附加段，不能跨越媒体拼成指令并吞掉用户输入。
            let before = &self.user[..self.user_files.first().map_or(self.user.len(), |f| f.0)];
            let skip = visible(before).map_or(0, |s| before.len() - s.len());
            let user = &self.user[skip..];
            self.items.message("user", Some(id), user)?;
            if !self.user_files.is_empty() {
                let mut anchor = String::new();
                let mut start = skip;
                for (offset, label, file) in self.user_files.drain(..) {
                    anchor.push_str(self.user.get(start..offset)?);
                    anchor.push_str(label);
                    start = offset;
                    self.items.attach("user", Some(id), file)?;
                }
                anchor.push_str(&self.user[start..]);
                self.items.overflow.user_anchor = Some(anchor);
            }
            self.user = String::new();
            self.replied = true;
        }
        Some(())
    }

    fn entry(mut self, number: usize, pending: &mut attachments::Pending) -> Option<Value> {
        self.start_reply(number)?;
        let id = if number == 0 {
            PREFIX_ID.to_owned()
        } else if let Some(id) = &self.user_id {
            format!("acp:history:{id}")
        } else {
            format!("acp:history:local-{}", number * 2 - 1)
        };
        let overflow = std::mem::take(&mut self.items.overflow);
        let mut items = self.items.finish();
        let fingerprint = overflow.materialize(&mut items, pending, self.user_id.is_some())?;
        let mut turn = json!({"id":id,"startedAt":null,"completedAt":null,"status":"completed","error":null,"stopReason":"end_turn"});
        if let Some(native) = self.native {
            for key in ["startedAt", "completedAt"] {
                if let Some(t) = native[key]
                    .as_i64()
                    .and_then(|v| jiff::Timestamp::from_second(v).ok())
                {
                    turn[key] = json!(t.to_string());
                }
            }
            match native["status"].as_str() {
                Some("interrupted") => {
                    turn["status"] = json!("interrupted");
                    turn["stopReason"] = json!("cancelled");
                }
                Some("failed") => {
                    turn["status"] = json!("failed");
                    turn["error"] = json!("Codex 回合执行失败");
                    turn.as_object_mut()?.remove("stopReason");
                }
                _ => (),
            }
        }
        if number == 0 {
            turn["acpBackground"] = Value::Bool(true);
        }
        turn["items"] = Value::Array(items);
        let entry = if let Some(fingerprint) = fingerprint {
            let mut entry = json!({"version":2,"turn":turn,"replayFingerprint":fingerprint});
            if let Some(native) = self.user_id {
                entry["acpMessageId"] = Value::String(native);
            }
            entry
        } else {
            turn
        };
        Some(entry)
    }
}

struct Staged {
    pending: attachments::Pending,
    data: NamedTempFile,
    end: u64,
    count: u64,
    recent: VecDeque<Value>,
    prior: Value,
    repair: Option<Repair>,
    changed: bool,
}

impl Staged {
    fn new(dir: &Path, task: String, prior: Value, repair: Option<Repair>) -> Option<Self> {
        Some(Self {
            pending: attachments::Pending::new(dir, task),
            data: NamedTempFile::new_in(dir).ok()?,
            end: 0,
            count: 0,
            recent: VecDeque::new(),
            prior,
            repair,
            changed: false,
        })
    }
    fn append(&mut self, entry: &Value) -> Option<()> {
        let mut line = serde_json::to_vec(entry).ok()?;
        line.push(b'\n');
        if line.len() > PAGE {
            return None;
        }
        self.data.write_all(&line).ok()?;
        self.end += line.len() as u64;
        self.count += 1;
        let turn = align::body(entry);
        if self.recent.len() == COUNT {
            self.recent.pop_front();
        }
        self.recent
            .push_back(json!({"id":turn["id"],"digest":digest::digest(turn)?}));
        Some(())
    }

    fn push(
        &mut self,
        mut turn: Turn,
        number: usize,
        previous: &mut Option<align::Previous>,
    ) -> Option<()> {
        if let Some(mode) = self.repair {
            turn.start_reply(number)?;
            return previous.as_mut()?.select(self, mode, &turn.items.finish());
        }
        let entry = turn.entry(number, &mut self.pending)?;
        match previous {
            Some(old) => old.merge(self, entry),
            None => self.append(&entry),
        }
    }
}

fn stage(
    dir: &Path,
    task: String,
    provider: String,
    plan: (Value, Option<Repair>),
    mut rx: mpsc::Receiver<ReplayEvent>,
) -> Option<Staged> {
    let (prior, repair) = plan;
    let codex = provider == "codex";
    // 原生分支可重分配消息标识，来源快照不能参与新会话的回放对齐。
    let mut previous = if prior.is_null() || prior["forkSnapshot"] == true {
        None
    } else {
        Some(align::Previous::open(dir, &prior, provider)?)
    };
    let mut out = Staged::new(dir, task, prior, repair)?;
    let mut current: Option<Turn> = None;
    let mut number = 0;
    let mut started = false;
    let mut next = None;
    loop {
        // 冷回放已在阻塞线程中。大段续文或工具结果在消费下一条通知前落盘。
        if let Some(turn) = &mut current
            && turn.items.overflow.archives.needs_flush()
        {
            turn.items.overflow.archives.flush(dir);
        }
        let update = match next.take().or_else(|| steering::event(&mut rx))? {
            ReplayEvent::Start => {
                // 供应商重试不能把两次 load 的内容拼接为同一份历史。
                if started && (current.is_some() || number != 0) {
                    return None;
                }
                started = true;
                continue;
            }
            ReplayEvent::Update(update) if started => update,
            ReplayEvent::Child(card, mut u) if started => {
                // 子会话公告可能早于首条用户消息。单独记录第零段，不生成虚构输入或改变后续回合编号。
                let turn = current.get_or_insert_with(|| Turn {
                    replied: true,
                    ..Turn::default()
                });
                turn.start_reply(number)?;
                let file = turn.media.message(&mut u, &mut out.pending)?;
                turn.items
                    .content(Some(&card), &u, file, None, |_, _, _| Some(()))?;
                continue;
            }
            ReplayEvent::Update(_) | ReplayEvent::Child(..) => continue,
            ReplayEvent::End => break,
        };
        // 原生压缩、目标执行或工具结果可能先于保留的第一条用户消息，按后台前缀保存。
        if codex && current.is_none() && update["sessionUpdate"] != "user_message_chunk" {
            current = Some(Turn {
                replied: true,
                ..Default::default()
            });
        }
        let kind = match update["sessionUpdate"].as_str()? {
            "user_message_chunk" => "user",
            "agent_message_chunk" => "assistant",
            "agent_thought_chunk" => "thought",
            "compaction_update"
            | "compaction_summary_chunk"
            | "session_message"
            | "session_message_chunk" => {
                let turn = current.as_mut()?;
                turn.start_reply(number)?;
                turn.items.notice(&update, |_, _, _| Some(()))?;
                continue;
            }
            "tool_call" | "tool_call_update" => {
                let turn = current.as_mut()?;
                turn.start_reply(number)?;
                turn.items.tool(&update, None)?;
                continue;
            }
            // 尚未投影的附件等不能静默丢弃，否则会把部分正文发布为完整历史。
            _ => return None,
        };
        let id = match &update["messageId"] {
            Value::Null => None,
            value => Some(
                value
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 1024)?,
            ),
        };
        if kind == "user" {
            if current
                .as_ref()
                .is_some_and(|t| t.user_id.as_deref() != id || (id.is_none() && t.replied))
            {
                let turn = current.as_mut()?;
                if repair.is_none()
                    && let (Some(old), Some(first), Some(incoming)) =
                        (previous.as_mut(), turn.user_id.as_deref(), id)
                    && let Some(message) =
                        old.steering(&mut out, first, incoming, turn.steering_count)?
                {
                    // 同一条引导可拆成多个通知。完整核对后才复用本地消息，首条原生回执保持不变。
                    next = Some(steering::consume(dir, message, &update, incoming, &mut rx)?);
                    turn.start_reply(number)?;
                    turn.items.steer(message)?;
                    turn.steering_count += 1;
                    continue;
                }
                out.push(current.take()?, number, &mut previous)?;
            }
            if current.is_none() {
                number += 1;
                current = Some(Turn {
                    user_id: id.map(str::to_owned),
                    native: if codex {
                        update.get("nativeTurn").cloned()
                    } else {
                        None
                    },
                    ..Turn::default()
                });
            }
        }
        let turn = current.as_mut()?;
        if kind == "thought" && update["content"]["type"] != "text" {
            return None;
        }
        let block = turn.media.project(&update["content"], &mut out.pending)?;
        if kind == "user" {
            if turn.replied {
                return None;
            }
            match block {
                media::Block::Text(text) if update["content"]["type"] == "text" => {
                    turn.user_text(&text, &mut out.pending)?;
                }
                media::Block::Text(text) => turn.append_user(&text)?,
                media::Block::Attachment(label, file) => {
                    turn.user_files.push((turn.user.len(), label, file))
                }
            }
        } else {
            turn.start_reply(number)?;
            match block {
                media::Block::Text(text) => turn.items.message(kind, id, &text)?,
                media::Block::Attachment(_, file) => turn.items.attach(kind, id, file)?,
            }
        }
    }
    if let Some(turn) = current {
        out.push(turn, number, &mut previous)?;
    }
    // 没有命中时直接丢弃暂存内容，不扫描剩余历史或切换代际。
    if (repair.is_some() && !out.changed) || (out.prior["forkSnapshot"] == true && out.count == 0) {
        return None;
    }
    if let Some(old) = previous {
        old.finish(&mut out)?;
    }
    out.data.as_file().sync_all().ok()?;
    Some(out)
}

impl Staged {
    fn publish(self, dir: &Path, cancel: &CancellationToken) -> Option<()> {
        let generation = Uuid::new_v4().to_string();
        let mut head = NamedTempFile::new_in(dir).ok()?;
        let mut next = json!({"generation":generation,"end":self.end,"recent":self.recent,"turnPending":false,"previous":[]});
        if !self.prior.is_null() {
            next["previous"] = json!([self.prior["generation"]]);
            if let Some(prefix) = self.prior.get("forkPrefix") {
                next["forkPrefix"] = prefix.clone();
                next["forkPending"] =
                    json!(self.prior["forkPending"] == true && self.count == prefix.as_u64()?);
            }
        }
        serde_json::to_writer(&mut head, &next).ok()?;
        head.as_file().sync_all().ok()?;
        // 锁内复核完整历史头，拒绝覆盖回放期间出现的追加或换代。
        if read_head(dir)? != self.prior || cancel.is_cancelled() {
            return None;
        }
        if !self.prior.is_null() {
            let (previous, committed) = pointer(&self.prior)?;
            let file = fs::symlink_metadata(dir.join(format!("{previous}.jsonl"))).ok()?;
            if !file.is_file() || file.len() != committed {
                return None;
            }
        }
        let path = dir.join(format!("{generation}.jsonl"));
        drop(self.data.persist_noclobber(&path).ok()?);
        // 淘汰中断时 current 可能已删除、附件只删了一半。允许增补缺少的文件，仍禁止覆盖冲突正文。
        let repair_files = !self.prior.is_null()
            || fs::symlink_metadata(dir.join("cache-evicted")).is_ok_and(|m| m.is_file());
        // 选择性修复只引用本地已有附件，不发布原生回放里额外的媒体。
        let publication = if self.repair.is_some() {
            attachments::Publication::default()
        } else if let Some(publication) = self.pending.publish(repair_files) {
            publication
        } else {
            let _ = fs::remove_file(path);
            return None;
        };
        let current = dir.join("current");
        if cancel.is_cancelled()
            || if self.prior.is_null() {
                head.persist_noclobber(current).is_err()
            } else {
                head.persist(current).is_err()
            }
        {
            let _ = fs::remove_file(path);
            return None;
        }
        publication.commit();
        // 先发布新指针，再回收已经失效的旧游标文件。只删除旧头验证过的代际。
        if let Some(expired) = self.prior["previous"].as_array() {
            for old in expired {
                if let Some(id) = old.as_str()
                    && id != generation
                    && old != &self.prior["generation"]
                {
                    let _ = fs::remove_file(dir.join(format!("{id}.jsonl")));
                }
            }
        }
        if self.prior.is_null() {
            cache::rebuilt(dir);
        }
        // 新正文已可见后才能清除淘汰标志。绝不因清理失败回滚已发布的代际。
        match fs::remove_file(dir.join("cache-evicted")) {
            Ok(()) => Some(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Some(()),
            _ => None,
        }
    }
}

#[derive(PartialEq)]
pub(super) enum Access {
    Writable,
    External,
}

pub(super) async fn load(
    host: &Host,
    scope: &Value,
    task: &Value,
    key: &str,
    dir: &Path,
    cancel: &CancellationToken,
    plan: (Value, Option<Repair>),
) -> Option<()> {
    match load_access(host, scope, task, key, dir, cancel, plan).await? {
        Access::Writable => Some(()),
        Access::External => None,
    }
}

pub(super) async fn load_access(
    host: &Host,
    scope: &Value,
    task: &Value,
    key: &str,
    dir: &Path,
    cancel: &CancellationToken,
    plan: (Value, Option<Repair>),
) -> Option<Access> {
    let id = task["id"].as_str()?;
    if task["status"] != "idle"
        || task["sessionId"].as_str()?.is_empty()
        || scope["runtimeWorkspaceRoots"].as_array()?.len() != 1
    {
        return None;
    }
    let cwd = authorized_directory(host, scope, Some(absolute(&task["cwd"])?)).await?;
    private_directory(dir.parent()?).await.ok()?;
    if private_directory(dir).await.ok()? != dir {
        return None;
    }
    let lock = format!("history:{}", project_path(dir));
    let owner = Catalog::claim(host, &lock).await.ok()??;
    let result = async {
        if metadata(host, scope, id, cancel).await? != *task {
            return None;
        }
        let (tx, rx) = mpsc::channel(1);
        let path = dir.to_owned();
        let stop = cancel.child_token();
        // 文件消费者失败时中止上游。取消也须等写盘工作结束，再释放跨宿主租约。
        let task_id = id.to_owned();
        let provider = task["provider"].as_str()?.to_owned();
        let writer = tokio::task::spawn_blocking(move || stage(&path, task_id, provider, plan, rx));
        let (response, staged) = tokio::join!(
            async {
                // 保留发送端直到恢复错误返回。否则 SDK 清理进程时，写入端会把通道关闭误判为写盘失败并取消恢复。
                let result = host
                    .agents
                    .restore_session(
                        host,
                        task,
                        key,
                        &cwd,
                        &stop,
                        crate::agents::Restore::Replay(tx.clone()),
                    )
                    .await;
                drop(tx);
                result
            },
            async {
                let staged = writer.await.ok().flatten();
                if staged.is_none() {
                    stop.cancel();
                }
                staged
            }
        );
        if task["provider"] == "codex" && matches!(response, Err(crate::agents::EXTERNAL_WRITER)) {
            return (metadata(host, scope, id, cancel).await? == *task).then_some(Access::External);
        }
        if let Some(bound) = response.ok()?.1 {
            // 空会话恢复没有原生回放终帧，不能把旧连接的残余通知发布为新会话历史。
            return (metadata(host, scope, id, cancel).await? == bound).then_some(Access::Writable);
        }
        let staged = staged?;
        if metadata(host, scope, id, cancel).await? != *task {
            return None;
        }
        let path = dir.to_owned();
        let cancel = cancel.clone();
        tokio::task::spawn_blocking(move || staged.publish(&path, &cancel))
            .await
            .ok()??;
        Some(Access::Writable)
    }
    .await;
    Catalog::release(host, &lock, &owner).await.ok()?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_pending_replay_keeps_live_order_and_restores_the_next_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let local = json!({"id":"original","status":"completed","items":[
            {"id":"local","type":"message","role":"user","text":"继续"},
            {"id":"acp:tool:a","type":"tool","name":"a","status":"completed","output":"OK"},
            {"id":"acp:message:thought:r","type":"reasoning","content":"","summary":"\n\n检查"},
            {"id":"acp:tool:b","type":"tool","name":"b","status":"completed"},
            {"id":"acp:message:assistant:msg_1","type":"message","role":"assistant","text":"完成"}
        ]});
        let mut saved = Staged::new(dir, "t".into(), Value::Null, None).unwrap();
        let fingerprint = align::fingerprint(&local).unwrap();
        saved
            .append(&json!({"version":2,"turn":local,"replayFingerprint":fingerprint}))
            .unwrap();
        saved.publish(dir, &CancellationToken::new()).unwrap();
        let mut head = read_head(dir).unwrap();
        head["turnPending"] = json!(true);
        turn::publish(dir, &head).unwrap();

        let replay = |provider: &str, id: &str, summary: &str, output: &str| {
            let updates = [
                json!({"sessionUpdate":"user_message_chunk","messageId":id,"content":{"type":"text","text":"继续"}}),
                json!({"sessionUpdate":"agent_thought_chunk","messageId":"r","content":{"type":"text","text":summary}}),
                json!({"sessionUpdate":"tool_call","toolCallId":"b","status":"completed"}),
                json!({"sessionUpdate":"tool_call","toolCallId":"a","status":"completed","rawOutput":output}),
                json!({"sessionUpdate":"agent_message_chunk","messageId":"msg_1","content":{"type":"text","text":"完成"}}),
                json!({"sessionUpdate":"user_message_chunk","messageId":"q2","content":{"type":"text","text":"继续"}}),
                json!({"sessionUpdate":"agent_message_chunk","messageId":"msg_2","content":{"type":"text","text":"正在验证"}}),
            ];
            let (tx, rx) = mpsc::channel(updates.len() + 2);
            tx.try_send(ReplayEvent::Start).unwrap();
            for update in updates {
                tx.try_send(ReplayEvent::Update(update)).unwrap();
            }
            tx.try_send(ReplayEvent::End).unwrap();
            stage(
                dir,
                "t".into(),
                provider.into(),
                (read_head(dir)?, None),
                rx,
            )?
            .publish(dir, &CancellationToken::new())
        };
        assert!(replay("acp-custom", "q1", "检查", "OK").is_none());
        assert!(replay("codex", "q1", "检查", "冲突").is_none());
        assert!(replay("codex", "q1", "检\n查", "OK").is_none());
        assert_eq!(read_head(dir).unwrap(), head);
        replay("codex", "q1", "检查", "OK").expect("工具完成顺序和摘要前导换行不应阻止恢复");
        let (turns, _) = disk(dir, "t", None).unwrap();
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0], local);
        assert_eq!(turns[1]["id"], "acp:history:q2");
        assert_eq!(turns[1]["items"][1]["text"], "正在验证");
        assert_eq!(read_head(dir).unwrap()["turnPending"], false);

        // 首次恢复后已保存原生回执。再次回放时即使正文完全相同也不能认领其他问题。
        assert!(replay("codex", "other", "\n\n检查", "OK").is_none());
        replay("codex", "q1", "\n\n检查", "OK").unwrap();
        assert_eq!(disk(dir, "t", None).unwrap().0, turns);
    }

    #[test]
    fn codex_interrupted_replay_keeps_unfinished_reply_only_for_the_same_receipt() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let replay = |id: &str, status: &str, text: Option<&str>| {
            let (tx, rx) = mpsc::channel(4);
            tx.try_send(ReplayEvent::Start).unwrap();
            tx.try_send(ReplayEvent::Update(
                json!({"sessionUpdate":"user_message_chunk","messageId":id,
                "nativeTurn":{"status":status},"content":{"type":"text","text":"继续"}}),
            ))
            .unwrap();
            if let Some(text) = text {
                tx.try_send(ReplayEvent::Update(
                    json!({"sessionUpdate":"agent_message_chunk","messageId":"msg_1",
                    "content":{"type":"text","text":text}}),
                ))
                .unwrap();
            }
            tx.try_send(ReplayEvent::End).unwrap();
            stage(dir, "t".into(), "codex".into(), (read_head(dir)?, None), rx)?
                .publish(dir, &CancellationToken::new())
        };
        replay("q", "interrupted", Some("中断前")).unwrap();
        assert!(replay("other", "interrupted", None).is_none());
        assert!(replay("q", "completed", None).is_none());
        assert!(replay("q", "interrupted", Some("另一条消息")).is_none());
        for missing in [None, Some(""), None] {
            replay("q", "interrupted", missing).expect("同一回合省略正文时保留已收到的增量");
            let (turns, _) = disk(dir, "t", None).unwrap();
            assert_eq!(turns.len(), 1);
            assert_eq!(turns[0]["items"][1]["text"], "中断前");
        }
        replay("q", "interrupted", Some("中断前的完整回复")).unwrap();
        assert_eq!(
            disk(dir, "t", None).unwrap().0[0]["items"][1]["text"],
            "中断前的完整回复"
        );
    }

    #[test]
    fn codex_replay_matches_reconnected_child_by_thread_and_message() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let replay = |session: &str, message: &str| {
            let (tx, rx) = mpsc::channel(6);
            tx.try_send(ReplayEvent::Start).unwrap();
            tx.try_send(ReplayEvent::Update(json!({"sessionUpdate":"user_message_chunk","messageId":"q","content":{"type":"text","text":"继续"}}))).unwrap();
            let prefix = format!("acp:child:{}:", session.replace(':', "%3A"));
            let child = json!({"type":"acp_subagent","id":prefix,"sessionId":session,"parentSessionId":"root","state":"idle","stopReason":"completed"});
            let update = json!({"sessionUpdate":"agent_message_chunk","messageId":message,"content":{"type":"text","text":"同文"}});
            tx.try_send(ReplayEvent::Child(child.into(), update))
                .unwrap();
            tx.try_send(ReplayEvent::End).unwrap();
            stage(
                dir,
                "t".into(),
                "codex".into(),
                (read_head(dir).unwrap(), None),
                rx,
            )
            .unwrap()
            .publish(dir, &CancellationToken::new())
            .unwrap();
            let (turns, _) = disk(dir, "t", None).unwrap();
            turns[0]["items"].as_array().unwrap().len()
        };
        assert_eq!(replay("leaf", "msg_1"), 3);
        assert_eq!(replay("leaf:generation:3", "msg_1"), 3);
        assert_eq!(replay("other:generation:3", "msg_1"), 5);
        assert_eq!(replay("leaf:generation:4", "msg_2"), 7);
    }

    #[test]
    fn child_history_can_precede_the_first_user_message() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for _ in 0..2 {
            let (tx, rx) = mpsc::channel(4);
            tx.try_send(ReplayEvent::Start).unwrap();
            let child = json!({"type":"acp_subagent","id":"acp:child:c:","sessionId":"c","parentSessionId":"p"});
            tx.try_send(ReplayEvent::Child(child.clone().into(), Value::Null))
                .unwrap();
            tx.try_send(ReplayEvent::Update(json!({"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"继续"}}))).unwrap();
            tx.try_send(ReplayEvent::End).unwrap();
            stage(
                dir,
                "t".into(),
                "acp-custom".into(),
                (read_head(dir).unwrap(), None),
                rx,
            )
            .unwrap()
            .publish(dir, &CancellationToken::new())
            .unwrap();
            let (turns, _) = disk(dir, "t", None).unwrap();
            assert_eq!(turns.len(), 2);
            assert_eq!(turns[0]["items"], json!([child]));
            assert_eq!(turns[0]["acpBackground"], true);
            assert_eq!(turns[1]["items"][0]["text"], "继续");
        }
    }

    #[test]
    fn successful_publish_retires_only_expired_generation() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let publish = |cancel: CancellationToken| {
            Staged::new(dir, "t".into(), read_head(dir).unwrap(), None)
                .unwrap()
                .publish(dir, &cancel)
        };
        let current = || {
            dir.join(format!(
                "{}.jsonl",
                read_head(dir).unwrap()["generation"].as_str().unwrap()
            ))
        };
        publish(CancellationToken::new()).unwrap();
        let first = current();
        publish(CancellationToken::new()).unwrap();
        let second = current();
        let stop = CancellationToken::new();
        stop.cancel();
        assert!(publish(stop).is_none());
        assert!(first.exists());
        publish(CancellationToken::new()).unwrap();
        assert!(!first.exists());
        assert!(second.exists() && current().exists());
    }
}
