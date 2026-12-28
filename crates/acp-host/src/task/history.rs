pub(super) mod attachments;
pub(super) mod cache;
mod continuation;
pub(super) mod fork;
mod input;
pub(super) mod queue;
mod replay;
pub(super) mod search;
pub(crate) use replay::rewind::invalidate;
pub(super) use replay::rewind::start as rewind;
pub(super) mod turn;
use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use codexly_service::encoding::encode_lower_hex;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
};
pub(crate) use turn::Background;

// 运行中的摘要、引导和指针各有独立预算。完整 JSONL 记录含转义、附件引用和换行，可独占一页。
const TURN: usize = 2 * 1024 * 1024;
const PAGE: usize = 4 * 1024 * 1024;
const COUNT: usize = 20;
pub(super) const SAFE: u64 = 9_007_199_254_740_991;

fn hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn generation(s: &str) -> bool {
    s.len() == 36
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
}

fn pointer(v: &Value) -> Option<(&str, u64)> {
    if v.get("incomplete").is_some_and(|x| x != true)
        || ["turnPending", "forkPending"]
            .iter()
            .any(|k| v.get(*k).is_some_and(|x| !x.is_boolean()))
        || v.get("forkPrefix")
            .is_some_and(|x| !x.as_u64().is_some_and(|n| (1..=SAFE).contains(&n)))
        || v.get("recent").is_some_and(|x| {
            !x.as_array().is_some_and(|a| {
                a.len() <= COUNT
                    && a.iter()
                        .all(|r| r["id"].is_string() && r["digest"].as_str().is_some_and(hex))
            })
        })
        || v.get("previous").is_some_and(|x| {
            !x.as_array().is_some_and(|a| {
                a.len() <= 7 && a.iter().all(|g| g.as_str().is_some_and(generation))
            })
        })
    {
        return None;
    }
    Some((
        v["generation"].as_str().filter(|s| generation(s))?,
        v["end"].as_u64().filter(|n| *n <= SAFE)?,
    ))
}

fn turn(line: &[u8]) -> Option<Value> {
    if line.len() + 1 > PAGE {
        return None;
    }
    let mut value: Value = serde_json::from_slice(line).ok()?;
    if value["version"] == 2 {
        value["replayFingerprint"].as_str().filter(|s| hex(s))?;
        value = value.get_mut("turn")?.take();
    }
    value["id"].as_str()?;
    public_titles(&mut value)?;
    Some(value)
}

// 历史中的运行态只对原连接有效。失去连接不能推断子会话已成功、失败或被取消。
fn unconfirm_child(item: &mut Value) {
    if item["type"] == "acp_subagent"
        && matches!(item["state"].as_str(), Some("running" | "requires_action"))
    {
        item["state"] = json!("unknown");
    }
}

fn public_titles(value: &mut Value) -> Option<()> {
    // 只在交付副本补齐旧工具标题，不改写原始 JSONL 或重新计算回放指纹。
    for item in value.get_mut("items")?.as_array_mut()? {
        public_title(item)?;
    }
    Some(())
}

fn public_title(item: &mut Value) -> Option<()> {
    if item["type"] == "tool" && item["name"].as_str()?.trim().is_empty() {
        item["name"] = json!("Tool");
    }
    Some(())
}

struct Pages {
    file: File,
    generation: String,
    pos: u64,
    data: Vec<u8>,
}

impl Pages {
    fn new(file: File, generation: &str, end: u64) -> Option<Self> {
        if end > file.metadata().ok()?.len() {
            return None;
        }
        Some(Self {
            file,
            generation: generation.to_owned(),
            pos: end,
            data: Vec::new(),
        })
    }

    fn cursor(&self, key: &str) -> Option<Value> {
        let end = self.pos + self.data.len() as u64;
        if end == 0 {
            return Some(Value::Null);
        }
        Some(json!(URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({"task":key,"generation":self.generation,"end":end})).ok()?
        )))
    }

    // 倒读时只消费完整回合，页首预读的字节留给下一页。首次读取和连续搜索共用相同的字节边界。
    fn next(&mut self, key: &str) -> Option<(Vec<Value>, Value)> {
        let data = &mut self.data;
        loop {
            if data.is_empty() && self.pos == 0 {
                return Some((vec![], Value::Null));
            }
            if !data.is_empty() && data.last() != Some(&b'\n') {
                return None;
            }
            let boundary = data.split_last().and_then(|(_, prior)| {
                prior
                    .iter()
                    .enumerate()
                    .rev()
                    .filter_map(|(i, &b)| (b == b'\n').then_some(i))
                    .nth(COUNT - 1)
            });
            let offset = if let Some(boundary) = boundary {
                boundary + 1
            } else if self.pos == 0 && data.len() <= PAGE {
                0
            } else if data.len() > PAGE {
                // 额外预读一个字节来辨认恰好占满一页的行。前一行的换行符留在缓冲中。
                data.iter().position(|&b| b == b'\n')? + 1
            } else {
                let n = (self.pos.min(PAGE as u64) as usize)
                    .min((PAGE + 1 - data.len()).min((data.len() + 1).max(65536)));
                self.pos -= n as u64;
                let old = data.len();
                data.resize(old + n, 0);
                data.copy_within(..old, n);
                self.file.seek(SeekFrom::Start(self.pos)).ok()?;
                self.file.read_exact(&mut data[..n]).ok()?;
                continue;
            };
            let turns = data
                .get(offset..data.len() - 1)?
                .split(|&b| b == b'\n')
                .map(turn)
                .collect::<Option<Vec<_>>>()?;
            data.truncate(offset);
            return Some((turns, self.cursor(key)?));
        }
    }
}

// 缺失与损坏必须区分，只有前者允许首次建库。
fn read_head(dir: &Path) -> Option<Value> {
    let path = dir.join("current");
    let meta = match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Some(Value::Null),
        other => other.ok()?,
    };
    if !meta.is_file() || meta.len() > TURN as u64 {
        return None;
    }
    let head: Value = serde_json::from_reader(io::BufReader::new(
        File::open(path).ok()?.take(TURN as u64 + 1),
    ))
    .ok()?;
    pointer(&head)?;
    Some(head)
}

// 绑定丢失时，历史缺口、未决回合或淘汰标记都不能当作“从未发送”的证据。
pub(crate) async fn empty_for_rebind(dir: PathBuf) -> bool {
    tokio::task::spawn_blocking(move || {
        for path in [dir.parent()?, &dir] {
            match fs::symlink_metadata(path) {
                Ok(m) if m.is_dir() => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Some(true),
                _ => return None,
            }
        }
        match fs::symlink_metadata(dir.join("cache-evicted")) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            _ => return None,
        }
        let head = read_head(&dir)?;
        Some(
            continuation::empty(&dir, &head)
                && head["forkPending"] != true
                && head["forkSnapshot"] != true,
        )
    })
    .await
    .ok()
    .flatten()
        == Some(true)
}

fn needs_replay(dir: &Path, head: &Value, codex_updated: Option<f64>) -> bool {
    head["incomplete"] == true || requires_replay_before_append(dir, head, codex_updated)
}

fn requires_replay_before_append(dir: &Path, head: &Value, codex_updated: Option<f64>) -> bool {
    if head.is_null()
        || head["turnPending"] == true
        || head.get("rewindPending").is_some()
        || fs::symlink_metadata(dir.join("cache-evicted")).is_ok()
    {
        return true;
    }
    // 旧版 Codex 历史没有待补回合标记，只有任务比非空历史更新时才回放。
    // 不改写原始头，发布时仍需与磁盘上的版本完整比对。
    if let Some(updated) = codex_updated
        && head.get("turnPending").is_none()
        && head["end"].as_u64().is_some_and(|end| end > 0)
    {
        return fs::symlink_metadata(dir.join("current"))
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .is_some_and(|time| updated > time.as_secs_f64());
    }
    false
}

fn disk(dir: &Path, key: &str, cursor: Option<&str>) -> Option<(Vec<Value>, Value)> {
    match open_pages(dir, key, cursor)? {
        Some(mut pages) => pages.next(key),
        None => Some((vec![], Value::Null)),
    }
}

fn open_pages(dir: &Path, key: &str, cursor: Option<&str>) -> Option<Option<Pages>> {
    // 申请租约期间目录可能刚刚创建，读取前再次排除符号链接。
    for path in [dir.parent()?, dir] {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_dir() => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound && cursor.is_none() => {
                return Some(None);
            }
            _ => return None,
        }
    }
    let head = read_head(dir)?;
    if head.is_null() && cursor.is_none() {
        return Some(None);
    }
    let (current, committed) = pointer(&head)?;
    let decoded: Value;
    let (generation, end) = if let Some(cursor) = cursor {
        if cursor.len() > 256 {
            return None;
        }
        decoded = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(cursor).ok()?).ok()?;
        let (id, end) = pointer(&decoded)?;
        // 游标不能扩大当前提交范围，旧代也必须仍由 current 引用。
        if decoded["task"] != key
            || (if id == current {
                end > committed
            } else {
                !head["previous"].as_array()?.iter().any(|v| v == id)
            })
        {
            return None;
        }
        (id, end)
    } else {
        (current, committed)
    };
    let path = dir.join(format!("{generation}.jsonl"));
    if !fs::symlink_metadata(&path).ok()?.is_file() {
        return None;
    }
    Some(Some(Pages::new(File::open(path).ok()?, generation, end)?))
}

async fn directory(path: PathBuf) -> Option<PathBuf> {
    match tokio::fs::symlink_metadata(&path).await {
        Ok(m) if m.is_dir() => tokio::fs::canonicalize(path).await.ok(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(path),
        _ => None,
    }
}

pub(super) async fn acquire(
    host: &Host,
    view: &mut views::View,
    id: &str,
) -> Option<(String, PathBuf, bool)> {
    let (key, dir) = location(host, id).await?;
    let acquired = view.acquire(host, &dir).await?;
    Some((key, dir, acquired))
}

async fn location(host: &Host, id: &str) -> Option<(String, PathBuf)> {
    let key = encode_lower_hex(Sha256::digest(id.as_bytes()));
    let history = host.agents.history_dir()?;
    // 历史目录尚不存在时也用应用目录的真实路径，避免目录创建后同一视图改用另一个锁键。
    let base = tokio::fs::canonicalize(history.parent()?).await.ok()?;
    let root = directory(base.join(history.file_name()?)).await?;
    let dir = directory(root.join(&key)).await?;
    Some((key, dir))
}

// 调用方已持有任务视图和缓存租约。淘汰可能只完成了一半，必须按原头完整回放后才可恢复配置或发送。
pub(super) async fn restore_evicted(
    host: &Host,
    view: &mut views::View,
    scope: &Value,
    task: &Value,
    key: &str,
    dir: &Path,
    cancel: &CancellationToken,
) -> Option<()> {
    match tokio::fs::symlink_metadata(dir.join("cache-evicted")).await {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Some(()),
        Ok(meta) if meta.is_file() => (),
        _ => return None,
    }
    if view.running.is_some()
        || view
            .live
            .as_ref()
            .is_some_and(|live| live.background.busy())
    {
        return None;
    }
    let path = dir.to_owned();
    let prior = tokio::task::spawn_blocking(move || read_head(&path))
        .await
        .ok()??;
    view.close_session().await;
    replay::load(host, scope, task, key, dir, cancel, (prior, None)).await
}

enum FirstPage {
    Cached(Vec<Value>, Value),
    Replay(Value, Option<replay::Repair>),
}

pub(super) async fn read(
    host: &Host,
    view: &mut views::View,
    message: &Value,
    id: &str,
    cancel: CancellationToken,
) -> Option<Value> {
    let scope = &message["scope"];
    let p = &message["params"];
    let cursor = match &p["cursor"] {
        Value::Null => None,
        v => Some(v.as_str()?.to_owned()),
    };
    if ["summary", "localOnly"]
        .iter()
        .any(|k| p.get(*k).is_some_and(|v| !v.is_boolean()))
    {
        return None;
    }
    let task = metadata(host, scope, id, &cancel).await?;
    let engine = task["provider"].as_str()?;
    let cwd = absolute(&task["cwd"])?;
    let title = task["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| task["preview"].as_str())
        .unwrap_or("新聊天");
    let seconds = task["updatedAt"].as_f64()?;
    let updated = jiff::Timestamp::from_millisecond((seconds * 1000.) as i64).ok()?;
    let (key, dir, acquired) = acquire(host, view, id).await?;
    let running = view.running.clone();
    let background = view
        .live
        .as_ref()
        .filter(|live| live.bound_to(&task))
        .map(|live| live.background.clone());
    // 固定后台提交边界，避免读盘后又把同一段当作活动快照重复插入。运行时前台已持有写入权。
    let mut boundary = match &background {
        Some(bg) if running.is_none() => Some(bg.writing.lock().await),
        _ => None,
    };
    let mut external = !acquired;
    let mut cached = None;
    let mut deferred = None;
    let mut replayed = false;
    if running.is_none()
        && view.failed.is_none()
        && acquired
        && !background.as_ref().is_some_and(|b| b.busy())
        && cursor.is_none()
        && p["localOnly"] != true
        && task["sessionId"].is_string()
    {
        let path = dir.clone();
        let codex_updated = (engine == "codex").then_some(seconds);
        let mode = match engine {
            "acp-codefree-o" => Some(replay::Repair::Tools),
            "acp-antigravity-acp" => Some(replay::Repair::Boundaries),
            _ => None,
        }
        .filter(|_| task["status"] == "idle");
        let task_key = key.clone();
        let first = tokio::task::spawn_blocking(move || {
            let prior = read_head(&path)?;
            // 断线或不完整历史优先整份恢复。仅完整首屏可触发针对旧格式的局部修复。
            if needs_replay(&path, &prior, codex_updated) {
                return Some(FirstPage::Replay(prior, None));
            }
            let (turns, next) = disk(&path, &task_key, None)?;
            if let Some(mode) = mode
                && turns.iter().any(|turn| mode.needed(turn))
            {
                return Some(FirstPage::Replay(prior, Some(mode)));
            }
            Some(FirstPage::Cached(turns, next))
        })
        .await
        .ok()??;
        match first {
            FirstPage::Cached(turns, next) => cached = Some((turns, next)),
            FirstPage::Replay(prior, mode)
                if task["status"] == "idle"
                    && prior["end"].as_u64().is_some_and(|end| end > 0)
                    && (engine == "codex"
                        || (engine == "acp-codefree-o" && p["summary"] == true)) =>
            {
                deferred = Some((prior, mode));
            }
            FirstPage::Replay(prior, mode) => {
                drop(boundary.take());
                view.close_session().await;
                let cold = prior.is_null();
                let result =
                    replay::load_access(host, scope, &task, &key, &dir, &cancel, (prior, mode))
                        .await;
                external = result == Some(replay::Access::External);
                replayed = result == Some(replay::Access::Writable) && p["localOnly"] == false;
                // 已有投影修复失败时继续展示最后一次提交的正文，下次首屏读取可重试。
                if result.is_none() && (cold || metadata(host, scope, id, &cancel).await? != task) {
                    return None;
                }
            }
        }
    }
    // 两端打开聊天时都请求摘要。缓存命中后后台恢复原会话，获取实际配置及占用状态。
    let check_access = cached.is_some()
        && p["localOnly"] == false
        && task["status"] == "idle"
        && !view.live.as_ref().is_some_and(|l| l.bound_to(&task));
    let pending = deferred.map(|plan| (plan, dir.clone(), key.clone()));
    let repair = acquired && running.is_none();
    let task_id = id.to_owned();
    let access_key = key.clone();
    let active = background.as_ref().is_some_and(|bg| bg.working());
    let claude = engine == "claude";
    let stop = cancel.clone();
    let (turns, cursor) = tokio::task::spawn_blocking(move || {
        let (mut turns, next) = match cached {
            Some(page) => page,
            None => disk(&dir, &key, cursor.as_deref())?,
        };
        // 视图串行处理同一任务。仅缓存租约持有方可增补附件，不改动历史代际和游标。
        if repair {
            replay::legacy::repair(&dir, &key, &task_id, &mut turns, &stop);
        }
        for turn in &mut turns {
            let items = turn["items"].as_array_mut()?;
            if claude {
                replay::legacy::hide_claude_mirrors(items);
            }
            if !active {
                for item in items {
                    unconfirm_child(item);
                }
            }
        }
        Some((turns, next))
    })
    .await
    .ok()??;
    if cancel.is_cancelled() {
        return None;
    }
    let access = if p["localOnly"] == true {
        "unavailable"
    } else if external {
        "external"
    } else if replayed || running.is_some() || task["sessionId"].is_null() || background.is_some() {
        "writable"
    } else {
        "unavailable"
    };
    let mut snapshot = json!({"runtime":"acp","id":id,"projectId":scope["id"],"engine":engine,"workspacePath":cwd,
        "title":title,"pinned":task["pinned"].as_bool()?,"updatedAt":format!("{updated:.3}"),"status":"idle",
        "turnsNextCursor":cursor,"contextUsage":null,"goal":null,"plan":null,"pendingRequests":[]});
    // 追加旧页时不覆盖首屏的写入权，除非本次读取明确受限。
    if p["cursor"].is_null() || external || p["localOnly"] == true {
        snapshot["writeAccess"] = json!(access);
    }
    snapshot["turns"] = Value::Array(turns);
    if let Some(failed) = &view.failed
        && failed.session == task["sessionId"]
        && p["cursor"].is_null()
    {
        let mut turn = failed.turn.clone();
        public_titles(&mut turn)?;
        snapshot["status"] = json!("failed");
        snapshot["turns"].as_array_mut()?.push(turn);
    }
    // 仅查询当前绑定的内存状态。读取历史不创建连接，也不向 Agent 发送额外请求。
    let live = view.live.as_ref().filter(|live| live.bound_to(&task));
    if running.is_some() && live.is_none() {
        return None;
    }
    if let Some(live) = live
        && let Some(state) = live.session_state(&cancel).await
    {
        snapshot["goal"] = state["goal"].clone();
        snapshot["acpSession"] = state;
        snapshot["contextUsage"] = live.context_usage()?;
    }
    // 在采集活动投影之前等待，快照与对应的事件检查点之间不能插入新的增量。
    host.wait_output().await;
    if cancel.is_cancelled() {
        return None;
    }
    if let Some(active) = running {
        // 所有异步工作已完成。采集投影、待审批及返回响应之间不再让出执行权。
        active
            .projection
            .borrow()
            .merge(&mut snapshot, p["cursor"].is_null())?;
        snapshot["pendingRequests"] = active.pending();
    }
    if let Some(bg) = background.as_ref() {
        bg.merge(&mut snapshot, p["cursor"].is_null())?;
    }
    if check_access {
        // 先显示已提交的缓存。恢复期间保持串行写入权，本地搜索仍可读取已提交代际。
        snapshot["writeAccess"] = json!("checking");
        host.complete(message["id"].as_i64()?, Ok(snapshot)).ok()?;
        drop(boundary);
        let identity = (scope["id"].as_str()?.to_owned(), id.to_owned());
        host.views.checking.borrow_mut().insert(identity.clone());
        let restored = async {
            let cwd = authorized_directory(host, scope, Some(cwd)).await?;
            if metadata(host, scope, id, &cancel).await? != task {
                return None;
            }
            Some(
                host.agents
                    .restore_session(
                        host,
                        &task,
                        &access_key,
                        &cwd,
                        &cancel,
                        crate::agents::Restore::Config {
                            overrides: [None; 2],
                            directories: None,
                            change: None,
                            state: true,
                            slot: Some(&mut view.live),
                        },
                    )
                    .await,
            )
        }
        .await;
        host.views.checking.borrow_mut().remove(&identity);
        // 首屏快照已经发出。先交付恢复出的真实配置，再通知前端刷新占用状态。
        let access = if let Some(Ok((state, _))) = restored {
            if state["configOptions"].is_array() {
                let _ = host.send(json!({"projectId":scope["id"],"event":{"provider":engine,"type":"acp.session.updated","taskId":id,"payload":{"state":state}}}));
            }
            "writable"
        } else if engine == "codex" && matches!(restored, Some(Err(crate::agents::EXTERNAL_WRITER)))
        {
            "external"
        } else {
            "unavailable"
        };
        let _=host.send(json!({"projectId":scope["id"],"event":{"provider":engine,"type":"acp.write_access.updated","taskId":id,"payload":{"access":access}}}));
        return Some(Value::Null);
    }
    if let Some((plan, dir, key)) = pending {
        // 保持任务串行权与缓存租约，先交付已有正文，再修复同一绑定，避免后台任务覆盖新回合。
        snapshot["writeAccess"] = json!("checking");
        host.complete(message["id"].as_i64()?, Ok(snapshot)).ok()?;
        drop(boundary);
        let identity = (scope["id"].as_str()?.to_owned(), id.to_owned());
        host.views.checking.borrow_mut().insert(identity.clone());
        view.close_session().await;
        let before = plan.0["generation"].clone();
        let load = replay::load_access(host, scope, &task, &key, &dir, &cancel, plan);
        tokio::pin!(load);
        let restored = tokio::select! {
            result=&mut load=>result,
            _=tokio::time::sleep(std::time::Duration::from_secs(20)),if engine=="acp-codefree-o"=>{
                // 取消后仍等待回放清理临时文件并归还跨进程锁。
                cancel.cancel();
                load.await
            }
        };
        host.views.checking.borrow_mut().remove(&identity);
        let mut payload = json!({"access":"unavailable"});
        if restored == Some(replay::Access::External) {
            payload["access"] = json!("external");
        } else if restored.is_some() {
            let path = dir.clone();
            if let Ok(Some(head)) = tokio::task::spawn_blocking(move || read_head(&path)).await {
                payload["access"] = json!("writable");
                if head["generation"] != before {
                    payload["historyChanged"] = json!(true);
                }
            }
        }
        let _=host.send(json!({"projectId":scope["id"],"event":{"provider":engine,"type":"acp.write_access.updated","taskId":id,"payload":payload}}));
        return Some(Value::Null);
    }
    Some(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn history_codex_legacy_pending_uses_only_newer_task_time() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let path = dir.join("current");
        fs::write(&path, b"{}").unwrap();
        let modified = fs::metadata(path)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64();
        let newer = Some(modified + 1.);
        let head = json!({"end":10});
        assert!(needs_replay(dir, &head, newer));
        assert!(!needs_replay(dir, &head, Some(modified)));
        assert!(!needs_replay(dir, &head, None));
        assert!(!needs_replay(dir, &json!({"end":0}), newer));
        assert!(!needs_replay(
            dir,
            &json!({"end":10,"turnPending":false}),
            newer
        ));
        assert!(needs_replay(dir, &json!({"turnPending":true}), None));
        assert!(needs_replay(dir, &json!({"incomplete":true}), None));
    }

    #[test]
    fn history_full_page_turn_preserves_both_neighbors() {
        let mut file = tempfile::tempfile().unwrap();
        let small = "{\"id\":\"tail\",\"items\":[]}\n";
        let mut line = "{\"id\":\"large\",\"items\":[],\"text\":\"".to_owned();
        line.push_str(&"a".repeat(PAGE - line.len() - 3));
        line.push_str("\"}\n");
        file.write_all(small.as_bytes()).unwrap();
        file.write_all(line.as_bytes()).unwrap();
        file.write_all(small.as_bytes()).unwrap();
        let mut pages = Pages::new(file, "gen", (PAGE + small.len() * 2) as u64).unwrap();
        for (id, more) in [("tail", true), ("large", true), ("tail", false)] {
            let (turns, cursor) = pages.next("task").unwrap();
            assert_eq!(turns.len(), 1);
            assert_eq!(turns[0]["id"], id);
            assert_eq!(cursor.is_string(), more);
        }
    }

    #[test]
    fn history_byte_limit_keeps_complete_utf8_records() {
        let mut file = tempfile::tempfile().unwrap();
        let line = format!(
            "{}\n",
            json!({"id":"x","items":[{"text":"中".repeat(500_000)}]})
        );
        file.write_all(line.repeat(3).as_bytes()).unwrap();
        let end = (line.len() * 3) as u64;
        assert!(Pages::new(file.try_clone().unwrap(), "gen", end + 1).is_none());
        let mut pages = Pages::new(file, "gen", end).unwrap();
        let (turns, cursor) = pages.next("key").unwrap();
        let (older, last) = pages.next("key").unwrap();
        assert_eq!(older.len(), 1);
        assert!(last.is_null());
        assert_eq!(turns.len(), 2);
        let decoded: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(cursor.as_str().unwrap()).unwrap())
                .unwrap();
        assert_eq!(decoded["end"], line.len());
        assert!(
            turn(
                json!({"id":"x","items":[],"text":"a".repeat(PAGE)})
                    .to_string()
                    .as_bytes()
            )
            .is_none()
        );
        assert!(
            turn(br#"{"version":2,"turn":{"id":"x","items":[]},"replayFingerprint":"bad"}"#)
                .is_none()
        );
    }
}
