use super::*;
mod background;
mod steering;
use crate::agents::{Catalog, Restore, private_directory};
pub(crate) use background::Background;
use std::io::Write;
pub(in crate::task) use steering::{UNSENT, steer};
use tempfile::NamedTempFile;
use uuid::Uuid;

pub(super) fn validate_input(input: &Value, retained: usize) -> Option<&str> {
    let text = input["text"].as_str()?;
    let files = input["textAttachments"].as_array()?;
    let mut bytes = text.len();
    let count = retained + files.len() + input::valid_media(input)?;
    if count > workspace::MAX_ATTACHMENT_REFS {
        return None;
    }
    for file in files {
        let name = file["name"].as_str()?;
        let body = file["text"].as_str()?;
        if file.as_object()?.len() != 2
            || name.is_empty()
            || name.chars().count() > 255
            || body.is_empty()
        {
            return None;
        }
        bytes += name.len() + body.len();
    }
    if bytes > workspace::max_content_bytes("text").ok()?
        || (text.trim().is_empty() && count == 0)
        || serde_json::to_vec(text).ok()?.len() > 512 * 1024
        || !input["skills"].as_array()?.is_empty()
        || input.as_object()?.len() != 5 + usize::from(input.get("directories").is_some())
    {
        return None;
    }
    Some(text)
}
fn validate(message: &Value) -> Option<&str> {
    let p = &message["params"];
    let text = validate_input(&p["input"], 0)?;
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
    } else {
        if p.as_object()?.keys().any(|k| {
            !matches!(
                k.as_str(),
                "taskId"
                    | "input"
                    | "idempotencyKey"
                    | "initialConfig"
                    | "configOverrides"
                    | "continuationSourceTaskId"
            )
        }) {
            return None;
        }
        if !codexly_service::acp_task_management::valid_prompt_config(p) {
            return None;
        }
        if let Some(value) = p.get("continuationSourceTaskId") {
            let id = value.as_str()?;
            if id.trim().is_empty()
                || id.encode_utf16().count() > 256
                || (p.get("initialConfig").is_none() && p.get("configOverrides").is_none())
            {
                return None;
            }
        }
    }
    Some(text)
}

pub(super) fn publish(dir: &Path, head: &Value) -> Option<()> {
    write_head(dir, head).ok()
}

fn write_head(dir: &Path, head: &Value) -> io::Result<()> {
    let mut temp = NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut temp, head)?;
    temp.as_file().sync_all()?;
    temp.persist(dir.join("current"))?;
    Ok(())
}

// 仅在阻塞池中重试瞬时文件错误。每次都从原始提交边界重写，绝不重发 prompt。
fn retry_write(mut write: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    for delay in [25, 100] {
        match write() {
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::Interrupted
                        | io::ErrorKind::WouldBlock
                        | io::ErrorKind::ResourceBusy
                        | io::ErrorKind::TimedOut
                ) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(delay))
            }
            result => return result,
        }
    }
    write()
}

fn empty_head(dir: &Path) -> Option<Value> {
    let generation = Uuid::new_v4().to_string();
    NamedTempFile::new_in(dir)
        .ok()?
        .persist_noclobber(dir.join(format!("{generation}.jsonl")))
        .ok()?;
    Some(json!({"generation":generation,"end":0,"recent":[]}))
}

// 在持有历史写锁时确认已提交边界。上次中断或回放留下的缺口不能被新回合掩盖。
fn prepare(dir: &Path, key: &str, task: &Value, mut head: Value) -> Option<Value> {
    if head.is_null() {
        head = empty_head(dir)?;
    } else {
        let updated = task["updatedAt"]
            .as_f64()
            .filter(|_| task["provider"] == "codex");
        if requires_replay_before_append(dir, &head, updated) {
            return None;
        }
        if head["incomplete"] == true {
            // 失败提示可能只存在于本地，原生回放无法逐项对齐。只允许沿已提交的失败历史续写，
            // 保留 incomplete 供下次读取修复，后续成功回合也不能掩盖旧缺口。
            let recent = head["recent"].as_array()?;
            if head["turnPending"] != false || head["end"] == 0 || recent.is_empty() {
                return None;
            }
            if head.get("incompleteReason").is_none() {
                // 旧宿主未记录缺口来源。仅首次续发读取末页，核实最近的前台回合及其提交回执。
                let (turns, _) = disk(dir, key, None)?;
                let last = turns.iter().rfind(|t| t["acpBackground"] != true)?;
                let receipt = recent.iter().find(|r| r["id"] == last["id"])?;
                if last["status"] != "failed" || receipt["digest"] != replay::digest::digest(last)?
                {
                    return None;
                }
                head["incompleteReason"] = json!("failed");
            } else if head["incompleteReason"] != "failed" {
                return None;
            }
        }
        if head.get("recent").is_some() {
            // 摘要已保存时只核对提交边界，避免每次发送都在写锁内解析整页历史。
            let (generation, end) = pointer(&head)?;
            let (mut file, _) =
                attachments::open(&dir.join(format!("{generation}.jsonl")), usize::MAX)?;
            if end > 0 {
                file.seek(SeekFrom::Start(end - 1)).ok()?;
                let mut last = [0];
                file.read_exact(&mut last).ok()?;
                if last[0] != b'\n' {
                    return None;
                }
            }
        } else {
            let (turns, _) = disk(dir, key, None)?;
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

fn append(
    dir: &Path,
    mut head: Value,
    turn: &Value,
    fingerprint: String,
    native: Option<String>,
) -> Option<()> {
    let (generation, end) = pointer(&head)?;
    let path = dir.join(format!("{generation}.jsonl"));
    let mut entry = json!({"version":2,"turn":turn,"replayFingerprint":fingerprint});
    if let Some(native) = native {
        entry["acpMessageId"] = Value::String(native);
    }
    let mut data = serde_json::to_vec(&entry).ok()?;
    data.push(b'\n');
    if data.len() > PAGE || end + data.len() as u64 > SAFE {
        return None;
    }
    let previous = head.clone();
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
        head["incompleteReason"] = json!("failed");
    }
    retry_write(|| {
        if read_head(dir).as_ref() != Some(&previous) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file() || meta.len() < end {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut file = File::options().write(true).open(&path)?;
        if meta.len() > end {
            file.set_len(end)?;
        }
        file.seek(SeekFrom::Start(end))?;
        file.write_all(&data)?;
        file.sync_all()?;
        write_head(dir, &head)
    })
    .ok()
}

// 计划只在当前回合有效。保留首次出现的顺序，替换和删除不能重排其他计划。
#[derive(Default)]
struct Plans(serde_json::Map<String, Value>);

const PLAN_LIMIT: usize = 256 * 1024;
pub(super) fn project_plan(source: &Value) -> Option<Value> {
    // 同时限制单条和累计状态，防止大量不同 ID 在一个长回合内无限增长。

    if serde_json::to_vec(source).ok()?.len() > PLAN_LIMIT {
        return None;
    }
    let plan = if let Some(content) = source.get("content") {
        json!({"explanation":content.as_str()?,"steps":[]})
    } else {
        let mut steps = Vec::new();
        for entry in source["entries"].as_array()? {
            let text = entry["content"].as_str()?;
            if text.is_empty() {
                return None;
            }
            let status = match entry["status"].as_str() {
                Some("completed") => "completed",
                Some("in_progress") => "in_progress",
                _ => "pending",
            };
            steps.push(json!({"text":text,"status":status}));
        }
        json!({"explanation":null,"steps":steps})
    };
    Some(plan)
}

impl Plans {
    fn update(&mut self, update: &Value) -> Option<Option<Value>> {
        let source = match update["sessionUpdate"].as_str()? {
            "plan" => update,
            "plan_update" => &update["plan"],
            "plan_removed" => {
                if self.0.shift_remove(update["planId"].as_str()?).is_none() {
                    return Some(None);
                }
                return self.merged().map(Some);
            }
            _ => return None,
        };
        let plan = project_plan(source)?;
        if update["sessionUpdate"] == "plan" {
            return Some(Some(plan));
        }
        let id = source["planId"].as_str().filter(|id| !id.is_empty())?;
        self.0.insert(id.to_owned(), plan);
        if serde_json::to_vec(&self.0).ok()?.len() > PLAN_LIMIT {
            return None;
        }
        self.merged().map(Some)
    }

    fn merged(&self) -> Option<Value> {
        let mut explanations = Vec::new();
        let mut steps = Vec::new();
        for plan in self.0.values() {
            if let Some(text) = plan["explanation"].as_str().filter(|s| !s.is_empty()) {
                explanations.push(text);
            }
            steps.extend(plan["steps"].as_array()?);
        }
        let explanation = (!explanations.is_empty()).then(|| explanations.join("\n\n"));
        Some(json!({"explanation":explanation,"steps":steps}))
    }
}

// 事件和快照共用一份活动正文，仅在读快照时复制条目，避免每个增量都复制整个回合。
#[derive(Default)]
pub(in crate::task) struct Projection {
    turn: Value,
    items: replay::items::Items,
    media: replay::media::Budget,
    plan: Value,
}

impl Projection {
    pub(in crate::task) fn background(&self) -> bool {
        self.turn["acpBackground"] == true
    }

    pub(super) fn merge(&self, snapshot: &mut Value, first: bool) -> Option<()> {
        snapshot["status"] = json!("running");
        snapshot["plan"] = self.plan.clone();
        if first {
            let mut turn = self.turn.clone();
            turn["items"]
                .as_array_mut()?
                .extend(self.items.values().cloned());
            public_titles(&mut turn)?;
            snapshot["turns"].as_array_mut()?.push(turn);
        }
        Some(())
    }
}

impl Host {
    pub(crate) fn task_notice(
        &self,
        project: &str,
        task: &str,
        provider: &str,
        u: &Value,
    ) -> Option<()> {
        // 会话提示不归属某一条消息，严重级别也不能改变回合的提交状态。
        let Some(title) = u["title"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Some(());
        };
        let mut payload = json!({"code":"acp_notice","level":"info","message":replay::overflow::prefix(title,8192)});
        for key in ["description", "severity"] {
            if let Some(value) = u[key].as_str().filter(|s| !s.is_empty()) {
                payload[key] = json!(replay::overflow::prefix(value, 8192));
            }
        }
        self.send(json!({"projectId":project,"event":{"provider":provider,"type":"task.notice","taskId":task,"payload":payload}})).ok()
    }
}

pub(in crate::task) struct Events<'a> {
    pub(in crate::task) host: &'a Host,
    project: &'a Value,
    provider: &'a str,
    task: &'a str,
    pub(in crate::task) id: String,
}

impl Events<'_> {
    pub(in crate::task) fn approval(
        &self,
        projection: &mut Projection,
        card: &Value,
        tool: &Value,
        view: &mut Value,
    ) -> Option<()> {
        // 审批可能先于工具通知到达，也可能只带调用 ID。沿用本子会话已投影的工具名称和输入。
        let mut patch = tool.clone();
        patch["sessionUpdate"] = json!("tool_call_update");
        self.content(projection, Some(card), &patch, None)?;
        let projected = projection.items.get(view["itemId"].as_str()?)?;
        if tool.get("title").is_none() && tool.get("name").is_none() {
            view["toolName"] = projected["name"].clone();
        }
        if view["input"].is_null() {
            view["input"] = projected["input"].clone();
        }
        Some(())
    }

    fn frame(&self, kind: &str, item: Option<&Value>, payload: Value) -> Value {
        let mut event =
            json!({"provider":self.provider,"type":kind,"taskId":self.task,"turnId":self.id});
        event["payload"] = payload;
        if let Some(id) = item {
            event["itemId"] = id.clone();
        }
        let mut frame = json!({"projectId":self.project});
        frame["event"] = event;
        frame
    }

    fn emit(&self, kind: &str, item: Option<&Value>, payload: Value) -> Option<()> {
        self.host.send(self.frame(kind, item, payload)).ok()
    }

    fn item(&self, kind: &str, item: &Value) -> Option<()> {
        let mut payload = json!({"item":item});
        public_title(&mut payload["item"])?;
        self.emit(kind, Some(&item["id"]), payload)
    }

    async fn ingest(
        &self,
        active: &interaction::Active,
        plans: &mut Plans,
        dir: &Path,
        card: Option<&Value>,
        mut u: Value,
    ) -> Option<()> {
        let file = if replay::media::Budget::rich(&u) {
            let mut budget = std::mem::take(&mut active.projection.borrow_mut().media);
            let file = budget.live(dir, self.task, &mut u).await?;
            active.projection.borrow_mut().media = budget;
            file
        } else {
            None
        };
        self.host.wait_output().await;
        let mut archives = {
            let mut projection = active.projection.borrow_mut();
            if card.is_some() || file.is_some() {
                self.content(&mut projection, card, &u, file)
            } else {
                self.update(plans, &mut projection, &u)
            }?;
            let archives = &mut projection.items.overflow.archives;
            if !archives.needs_flush() {
                return Some(());
            }
            std::mem::take(archives)
        };
        // 同一回合串行消费，写盘期间允许其他请求读取快照或中断，不持有投影借用。
        let dir = dir.to_owned();
        let saved = tokio::task::spawn_blocking(move || {
            archives.flush(&dir);
            archives
        })
        .await
        .ok()?;
        active.projection.borrow_mut().items.overflow.archives = saved;
        Some(())
    }

    fn update(&self, plans: &mut Plans, projection: &mut Projection, u: &Value) -> Option<()> {
        match u["sessionUpdate"].as_str()? {
            "plan" | "plan_update" | "plan_removed" => {
                if let Some(plan) = plans.update(u)? {
                    self.emit("plan.updated", None, json!({"plan":plan}))?;
                    projection.plan = if u["sessionUpdate"] == "plan_removed" && plans.0.is_empty()
                    {
                        Value::Null
                    } else {
                        plan
                    };
                }
                Some(())
            }
            "notice" => self
                .host
                .task_notice(self.project.as_str()?, self.task, self.provider, u),
            "usage_update" => {
                // 上下文占用和本回合累计输出是两个独立计数。无效采样不影响正文提交。
                let Some(usage) = crate::agents::context_usage(u) else {
                    return Some(());
                };
                let mut payload = json!({"usage":usage});
                if let Some(output) = u["_meta"]["codexly.dev/turnOutputTokens"]
                    .as_u64()
                    .filter(|n| *n <= SAFE)
                {
                    payload["outputTokens"] = json!(output);
                }
                self.emit("usage.updated", None, payload)
            }
            "user_message_chunk" => {
                // 仅保留首个用户回显的原生标识，避免后续引导覆盖回退锚点。正文始终采用本地输入。
                if projection.items.native_user.is_none() {
                    projection.items.native_user = u["messageId"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty() && s.len() <= 1024)
                        .map(str::to_owned);
                }
                Some(())
            }
            "available_commands_update"
            | "config_option_update"
            | "current_mode_update"
            | "session_info_update" => Some(()),
            _ => self.content(projection, None, u, None),
        }
    }
    fn content(
        &self,
        projection: &mut Projection,
        card: Option<&Value>,
        u: &Value,
        file: Option<Value>,
    ) -> Option<()> {
        projection.items.content(
            card,
            u,
            file,
            Some((&self.host.views.outputs, self.project.as_str()?, self.task)),
            |kind, item, delta| {
                if let Some(delta) = delta {
                    let mut payload = json!({"delta":delta});
                    if kind == "reasoning.delta" {
                        payload["field"] = json!("summary");
                    }
                    self.emit(kind, Some(&item["id"]), payload)
                } else {
                    self.item(kind, item)
                }
            },
        )
    }
}

pub(in crate::task) struct Commit {
    head: Value,
    pub(super) turn: Value,
    overflow: replay::overflow::Overflow,
    native: Option<String>,
    pub(super) session: Value,
}

async fn prepare_commit(
    events: &Events<'_>,
    session: Value,
    head: Value,
    mut turn: Value,
    mut items: replay::items::Items,
    disconnected: bool,
) -> Option<Box<Commit>> {
    let native = items.native_user.take();
    let mut overflow = std::mem::take(&mut items.overflow);

    let interrupted = turn["status"] == "interrupted";
    let entries = turn["items"].as_array_mut()?;
    entries.extend(items.into_values());
    for item in entries {
        if disconnected {
            unconfirm_child(item);
        }
        // 工具终态与文件卡片已实时交付。未确认结束的工具只能标记为失败或中断。
        if item["type"] == "file_change" || replay::items::terminal(item) {
            continue;
        }
        if item["type"] == "tool" {
            if matches!(item["status"].as_str(), Some("completed" | "failed")) {
                item.as_object_mut()?.shift_remove("liveOutputId");
                continue;
            }
            if let Some(id) = item["liveOutputId"].as_str()
                && let Some(text) = events.host.views.outputs.finish(id, None, |_| {})
            {
                item["output"] = overflow.update(
                    item["id"].as_str()?,
                    "output",
                    &text,
                    item.get("output"),
                    true,
                )?;
            }
            item["status"] = json!(if interrupted { "interrupted" } else { "failed" });
        }
        // 收尾时可能一次补齐大量未结束的条目。逐条检查余量，不在持有投影借用时等待。
        events.host.wait_output().await;
        events.item("item.completed", item)?;
        item.as_object_mut()?.shift_remove("liveOutputId");
    }
    Some(Box::new(Commit {
        head,
        turn,
        overflow,
        native,
        session,
    }))
}

impl Commit {
    // 失败后保留原始正文，下次发送前重新取得租约并核对历史头，只补交同一个回合。
    fn write(&self, dir: &Path, task: String) -> Option<Value> {
        let mut turn = self.turn.clone();
        let mut pending = attachments::Pending::new(dir, task);
        let fingerprint =
            self.overflow
                .materialize(turn["items"].as_array_mut()?, &mut pending, true)??;
        steering::split_users(&mut turn, &mut pending)?;
        let publication = pending.publish(true)?;
        if !self.overflow.archives.is_empty()
            || turn["items"].as_array()?.iter().any(|v| {
                (v["role"] == "user" && v.get("attachments").is_some())
                    || (turn["status"] == "interrupted"
                        && v["role"] == "assistant"
                        && v["text"].as_str().is_some_and(|text| !text.is_empty()))
            })
        {
            cache::preserve_history(dir)?;
        }
        append(
            dir,
            self.head.clone(),
            &turn,
            fingerprint,
            self.native.clone(),
        )?;
        publication.commit();
        public_titles(&mut turn)?;
        Some(turn)
    }

    async fn save(slot: &mut Option<Box<Self>>, dir: PathBuf, task: &str) -> Option<Value> {
        let commit = slot.take()?;
        let task = task.to_owned();
        let (saved, failed) = tokio::task::spawn_blocking(move || {
            let result = commit.write(&dir, task);
            let failed = result.is_none().then_some(commit);
            (result, failed)
        })
        .await
        .ok()?;
        *slot = failed;
        saved
    }
}

async fn recover(
    host: &Host,
    view: &mut views::View,
    scope: &Value,
    task: &Value,
    dir: &Path,
) -> Option<()> {
    let Some(failed) = &view.failed else {
        return Some(());
    };
    if failed.session != task["sessionId"] {
        return None;
    }
    let id = task["id"].as_str()?;
    let events = Events {
        host,
        project: &scope["id"],
        provider: task["provider"].as_str()?,
        task: id,
        id: failed.turn["id"].as_str()?.to_owned(),
    };
    let lock = format!("history:{}", project_path(dir));
    let owner = Catalog::claim(host, &lock).await.ok()??;
    let saved = Commit::save(&mut view.failed, dir.to_owned(), id).await;
    Catalog::release(host, &lock, &owner).await.ok()?;
    host.wait_output().await;
    events.emit("turn.completed", None, json!({"turn":saved?}))
}

pub(in crate::task) enum StartError {
    Unsent,
    Agent(&'static str),
}

impl From<&'static str> for StartError {
    fn from(code: &'static str) -> Self {
        // 只透传目录协议认可的确定性错误，不能把内部诊断或不确定的执行结果暴露为可重试。
        if codexly_service::local_catalog::confirmed_not_submitted(code) {
            Self::Agent(code)
        } else {
            Self::Unsent
        }
    }
}

pub(in crate::task) async fn start<'a>(
    host: &Host,
    entry: &'a tokio::sync::Mutex<views::View>,
    guard: &mut Option<tokio::sync::MutexGuard<'a, views::View>>,
    message: &Value,
    cancel: &CancellationToken,
    delivery: Option<&mut queue::Delivery>,
) -> Result<Value, StartError> {
    use StartError::Unsent;
    let view = guard.as_deref_mut().ok_or(Unsent)?;
    let text = validate(message).ok_or(Unsent)?;
    let scope = &message["scope"];
    let id = message["params"]["taskId"].as_str().ok_or(Unsent)?;
    let mut task = metadata(host, scope, id, cancel).await.ok_or(Unsent)?;
    if task["status"] != "idle"
        || task["archived"] != false
        || scope["runtimeWorkspaceRoots"]
            .as_array()
            .ok_or(Unsent)?
            .len()
            != 1
    {
        return Err(Unsent);
    }
    let cwd = authorized_directory(host, scope, Some(absolute(&task["cwd"]).ok_or(Unsent)?))
        .await
        .ok_or(Unsent)?;
    let (key, dir, held) = acquire(host, view, id).await.ok_or(Unsent)?;
    if !held {
        return Err(Unsent);
    }
    private_directory(dir.parent().ok_or(Unsent)?)
        .await
        .map_err(|_| Unsent)?;
    if private_directory(&dir).await.map_err(|_| Unsent)? != dir
        || metadata(host, scope, id, cancel).await.ok_or(Unsent)? != task
    {
        return Err(Unsent);
    }
    recover(host, view, scope, &task, &dir)
        .await
        .ok_or(Unsent)?;
    restore_evicted(host, view, scope, &task, &key, &dir, cancel)
        .await
        .ok_or(Unsent)?;
    let params = &message["params"];
    let first =
        params.get("initialConfig").is_some() || params.get("continuationSourceTaskId").is_some();
    if first {
        let path = dir.clone();
        if !tokio::task::spawn_blocking(move || {
            read_head(&path).is_some_and(|head| continuation::empty(&path, &head))
        })
        .await
        .map_err(|_| Unsent)?
        {
            return Err(Unsent);
        }
    }
    // 宿主退出后原窗口可以直接续发，未必会重新读首屏。与新分支一样，先按原生会话
    // 校准历史，保留写入权和历史边界校验。只回放已发生的内容，不重发中断的输入。
    if task["sessionId"].is_string() {
        let path = dir.clone();
        let head = tokio::task::spawn_blocking(move || read_head(&path))
            .await
            .map_err(|_| Unsent)?
            .ok_or(Unsent)?;
        let interrupted = head["turnPending"] == true;
        if interrupted || head["forkSnapshot"] == true {
            if view
                .live
                .as_ref()
                .is_some_and(|live| live.background.busy())
            {
                return Err(Unsent);
            }
            view.close_session().await;
            replay::load(host, scope, &task, &key, &dir, cancel, (head, None))
                .await
                .ok_or(Unsent)?;
            if interrupted {
                host.wait_output().await;
                host.send(
                    json!({"projectId":scope["id"],"event":{"provider":task["provider"],
                    "type":"acp.write_access.updated","taskId":id,
                    "payload":{"access":"writable","historyChanged":true}}}),
                )?;
            }
        }
    }
    let context = continuation::prepare(host, scope, &task, params, &dir, cancel)
        .await
        .ok_or(Unsent)?;
    // 优先沿用创建时的常驻连接。短连接初始化完成后最多再恢复一次，避免重复投递。
    let mut retried = false;
    let overrides = [params.get("initialConfig"), params.get("configOverrides")];
    let mut options = loop {
        let restore = Restore::Config {
            overrides,
            directories: message["params"]["input"].get("directories"),
            change: None,
            state: false,
            slot: Some(&mut view.live),
        };
        let (options, bound) = host
            .agents
            .restore_session(host, &task, &key, &cwd, cancel, restore)
            .await?;
        if let Some(bound) = bound {
            task = bound;
        }
        if let Some(live) = &view.live {
            if retried
                || live.background.busy()
                || !crate::agents::missing_prompt_model(&task["provider"], &options, overrides)
            {
                break options;
            }
            // 只在发送前重读同一会话。关闭后仍要核对任务身份，绝不重放 prompt。
            view.close_session().await;
        }
        if retried {
            return Err(Unsent);
        }
        retried = true;
        let current = metadata(host, scope, id, cancel).await.ok_or(Unsent)?;
        if task != current {
            return Err(Unsent);
        }
    };
    if !message["params"]["input"]["images"]
        .as_array()
        .ok_or(Unsent)?
        .is_empty()
        && !view.live.as_ref().ok_or(Unsent)?.supports_images()
    {
        return Err(Unsent);
    }
    if let Some(model) = message["params"]["options"].get("model")
        && !options.as_array().ok_or(Unsent)?.iter().any(|o| {
            (o["category"] == "model" || o["id"] == "model") && o["currentValue"] == *model
        })
    {
        return Err(Unsent);
    }
    // 与同连接的后台写入串行。前台仍在提交时，后台可以消费事件和答复请求。
    let background = view.live.as_ref().ok_or(Unsent)?.background.clone();
    let mut writing = Some(background.writing.lock().await);
    background
        .finish(host, &scope["id"], id, false)
        .await
        .ok_or(Unsent)?;
    let lock = format!("history:{}", project_path(&dir));
    let owner = Catalog::claim(host, &lock)
        .await
        .map_err(|_| Unsent)?
        .ok_or(Unsent)?;
    let events = Events {
        host,
        project: &scope["id"],
        task: id,
        provider: task["provider"].as_str().ok_or(Unsent)?,
        id: Uuid::new_v4().to_string(),
    };
    let mut pending_files = None;
    let mut submitted = false;
    let mut active = false;
    let result = async {
        let view=guard.as_deref_mut()?;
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
        let cancel_for_stage=cancel.clone();
        let task_id=id.to_owned();
        let (mut head,input::Input{blocks,files,anchor:user_anchor,retained,publication})=tokio::task::spawn_blocking(move||{
            let head=read_head(&path)?;
            if first && !continuation::empty(&path,&head){return None;}
            // 接续临时文件必须保留到目标历史与 Agent 副本都已写入。
            let (mut input,_temp)=context;
            let _fork=if head["forkPending"]==true {
                continuation::attach(&path,&name,&prior,&mut input,&path,None,&cancel_for_stage)?
            }else{None};
            let staged=input::stage(&path,task_id,&input)?;
            Some((prepare(&path,&name,&prior,head)?,staged))
        }).await.ok()??;
        pending_files=Some((publication,retained));
        let running=host.call("task.patch",patch("active")).await;
        active=running.is_some();
        let prepared=async {
            let row=running?;
            let live=view.live.as_mut()?;
            // 初始配置先于本轮覆盖值。复用模型优先的严格校验，任何一项失败都不能发送。
            for config in ["initialConfig","configOverrides"] {
                if let Some(values)=params.get(config) && !values.as_object()?.is_empty(){
                    options=live.request(Some(values),false,cancel).await.ok()?;
                }
            }
            live.prepare_prompt(host,&key,&row,&options,cancel).await.ok()
        }.await.is_some();
        let mut title=if prepared && !cancel.is_cancelled() && head["end"]==0 && task["title"]=="" {
            tokio::select!{
                _=cancel.cancelled()=>None,
                job=crate::task::Title::prepare(host,scope,&task,&params["input"])=>job,
            }
        }else{None};
        // 用户消息、回合开始和提交回执必须连续入队。等待期间仍可取消尚未交付的请求。
        if prepared {
            tokio::select! {
                _ = cancel.cancelled() => (),
                _ = host.wait_output() => (),
            }
        }
        if !prepared || cancel.is_cancelled(){
            drop(writing.take());
            if params.get("initialConfig").is_some() || params.get("configOverrides").is_some(){
                view.close_session().await;
            }
            // 未发送时撤销本次待补标记，保留已确认的历史字节和原生绑定。
            let path=dir.clone();
            tokio::task::spawn_blocking(move||{
                if read_head(&path)?!=head{return None;}
                head["turnPending"]=json!(false);
                publish(&path,&head)
            }).await.ok()??;
            return None;
        }
        let mut user=json!({
            "type":"message","role":"user","id":format!("acp:message:user:{}",Uuid::new_v4()),"text":text
        });
        if !files.is_empty(){user["attachments"]=Value::Array(files);}
        let turn=json!({
            "id":events.id,"status":"running","startedAt":jiff::Timestamp::now().to_string(),
            "completedAt":null,"error":null,"items":[user]
        });
        events.emit("item.started",Some(&user["id"]),json!({"item":user}))?;
        events.emit("turn.started",None,json!({"turn":turn}))?;
        if let Some(delivery)=delivery {
            // 队列已被领取。即使目录回执丢失也必须继续已接受的回合，不能退回待发送状态。
            delivery.accept(host,&turn,&task["provider"]).await;
        }else{
            host.respond(message["id"].as_i64()?,Ok(&turn)).ok()?;
        }
        submitted=true;
        let (publication,retained)=pending_files.take()?;
        publication.commit();
        if let Some(dir)=retained{let _=dir.keep();}
        use crate::agents::{Prompt,PromptEvent};
        let control=std::rc::Rc::new(interaction::Active::new(scope["id"].as_str()?,id,events.provider,view.live.as_ref()?.opened.clone()));
        host.views.submitted(&control,&message["params"]);
        host.views.active.borrow_mut().insert(events.id.clone(),control.clone());
        let (tx,mut rx)=tokio::sync::mpsc::channel(1);
        let mut plans=Plans::default();
        control.projection.borrow_mut().turn=turn;
        view.running=Some(control.clone());
        // 回合继续持有历史写锁、缓存租约和常驻连接。只让出视图锁供其他页面订阅和读快照。
        // 文件、图片或接续历史里的斜杠文本不是用户命令，不能触发目标等本地操作。
        let command=blocks.len()==1 && user.get("attachments").is_none() && blocks[0]["text"]==user["text"] && user["text"].as_str()?.trim_start().starts_with('/');
        let prompt=Prompt{blocks,command,output:tx,interrupt:control.interrupt.clone()};
        // 退出命令照常保留任务预览，但不能在身份变化后又向模型提交标题生成请求。
        if prompt.is_logout(events.provider) {title=None;}
        let response=view.live.as_ref()?.prompt(host,prompt);
        drop(guard.take());
        let mut valid=true;
        let mut failure=None;
        // 提交后取消等待不等于撤回发送。消费完所有已接收通知才允许提交终态。
        let consume=async {
            while let Some(update)=rx.recv().await {
                let mut expired=interaction::Expired::default();
                match update {
                    PromptEvent::Failed(message)=>failure=Some(message),
                    PromptEvent::Child(card,u,cancelled)=>{
                        if valid {valid=events.ingest(&control,&mut plans,&dir,Some(&card),u).await.is_some();}
                        if cancelled {
                            let stopped=|view:&Value|view["acpSubagent"]["sessionId"]==card["sessionId"];
                            control.expire(&mut expired,stopped);
                            background.expire(host,&mut expired,stopped);
                        }
                    }
                    PromptEvent::Update(u)=>if valid {valid=events.ingest(&control,&mut plans,&dir,None,u).await.is_some();},
                    PromptEvent::Interaction(p,child,kind,reply)=>{
                        host.wait_reply().await;
                        control.ask(&events,p,child.as_deref(),kind,reply);
                    }
                    PromptEvent::Flush=>(),
                    PromptEvent::Withdraw=>{
                        control.expire(&mut expired,|_|false);
                        background.expire(host,&mut expired,|_|false);
                    }
                    PromptEvent::Interrupted=>{
                        control.sent.cancel();
                        control.expire(&mut expired,|q|q.get("acpSubagent").is_none());
                    }
                }
                expired.publish(host).await;
                // 用户回显和状态通知不代表 Agent 已开始回复。没有输出时等成功终态再触发。
                if valid && title.is_some() && control.projection.borrow().items.values().any(|i| i["role"]!="user")
                    && let Some(job)=title.take(){
                    let _=host.titles.try_send(job);
                }
            }
        };
        let (response,())=tokio::join!(response,consume);
        control.sent.cancel();
        let mut locked=entry.lock().await;
        let expired=background.finish_turn(host,&events.id,&control);
        locked.running=None;
        *guard=Some(locked);
        control.finished.cancel();
        expired.publish(host).await;
        let Projection{mut turn,mut items,..}=control.projection.take();
        turn["completedAt"]=json!(jiff::Timestamp::now().to_string());
        match response {
            Ok(reason) if valid => {
                let status=if reason=="end_turn"||reason=="refusal"{"completed"}else{"interrupted"};
                if status=="completed" && let Some(job)=title {
                    let _=host.titles.try_send(job);
                }
                turn["status"]=json!(status);
                turn["stopReason"]=reason;
            }
            result => {
                turn["status"]=json!("failed");
                let fallback=result.err().unwrap_or("未能完整读取智能体的回复");
                turn["error"]=Value::String(failure.unwrap_or_else(||fallback.to_owned()));
            }
        }
        items.overflow.user_anchor=user_anchor;
        let slot=&mut guard.as_deref_mut()?.failed;
        *slot=Some(prepare_commit(&events,task["sessionId"].clone(),head,turn,items,background.closed.get()).await?);
        let saved=Commit::save(slot,dir,id).await?;
        host.call("task.patch",patch("idle")).await?;
        active=false;
        Some(events.frame("turn.completed",None,json!({"turn":saved})))
    }.await;
    if let Some((publication, retained)) = pending_files {
        publication.rollback(retained).await;
    }
    if active {
        host.call(
            "task.patch",
            json!({"id":id,"status":"idle","sessionId":task["sessionId"]}),
        )
        .await;
    }
    Catalog::release(host, &lock, &owner).await.ok();
    if !submitted {
        return Err(Unsent);
    }
    // 已发回执后只交付终态事件，不能让上层将保存失败视为允许重发。
    Ok(result.unwrap_or_else(|| {
        events.frame(
            "provider.error",
            None,
            json!({
                "code":"internal_error","message":"回合保存失败，请重新加载任务","willRetry":false
            }),
        )
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_append_large_turn_allows_following_turn() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let head = empty_head(dir).unwrap();
        publish(dir, &head).unwrap();
        let big = json!({"id":"long","status":"completed","items":[{"type":"message","role":"assistant","id":"a","text":"中".repeat(800_000)}]});
        append(dir, head, &big, "a".repeat(64), None).unwrap();
        let next = json!({"id":"next","status":"completed","items":[]});
        append(dir, read_head(dir).unwrap(), &next, "b".repeat(64), None).unwrap();
        let (turns, cursor) = disk(dir, "task", None).unwrap();
        assert_eq!(turns, [big, next]);
        assert!(cursor.is_null());
    }

    #[test]
    fn history_append_checks_committed_boundary_before_marking_pending() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let generation = Uuid::new_v4().to_string();
        let path = dir.join(format!("{generation}.jsonl"));
        let head = json!({"generation":generation,"end":3,"recent":[]});
        let start = || prepare(dir, "t", &Value::Null, head.clone());
        for data in [b"{}".as_slice(), b"{}x"] {
            fs::write(&path, data).unwrap();
            assert!(start().is_none());
            assert!(!dir.join("current").exists());
        }
        fs::write(&path, b"{}\npartial").unwrap();
        assert_eq!(start().unwrap()["turnPending"], true);
    }

    #[test]
    fn history_legacy_failure_requires_a_committed_turn_and_no_pending_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let mut head = empty_head(dir).unwrap();
        let path = dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap()));
        let start = |h: &Value| prepare(dir, "t", &Value::Null, h.clone());
        for status in ["completed", "failed"] {
            let turn = json!({"id":"t1","status":status,"items":[]});
            let data = format!("{turn}\n");
            fs::write(&path, &data).unwrap();
            head["end"] = json!(data.len());
            head["recent"] = json!([{"id":"t1","digest":replay::digest::digest(&turn).unwrap()}]);
            head["incomplete"] = json!(true);
            head["turnPending"] = json!(false);
            publish(dir, &head).unwrap();
            if status == "completed" {
                assert!(start(&head).is_none());
            }
        }
        for (key, value) in [
            ("turnPending", json!(true)),
            ("recent", json!([{"id":"t1","digest":"a".repeat(64)}])),
            ("rewindPending", json!({"last":"t1"})),
            ("rewindPending", Value::Null),
        ] {
            let mut pending = head.clone();
            pending[key] = value;
            assert!(start(&pending).is_none(), "{pending}");
        }
        fs::write(dir.join("cache-evicted"), []).unwrap();
        assert!(start(&head).is_none());
        fs::remove_file(dir.join("cache-evicted")).unwrap();
        assert_eq!(read_head(dir).unwrap(), head);
        let pending = start(&head).unwrap();
        assert_eq!(pending["turnPending"], true);
        assert_eq!(pending["incomplete"], true);
    }

    #[test]
    fn history_retries_only_transient_errors_and_stops_after_three_attempts() {
        let mut attempts = 0;
        retry_write(|| {
            attempts += 1;
            if attempts == 1 {
                Err(io::ErrorKind::WouldBlock.into())
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(attempts, 2);
        for (error, expected) in [
            (io::ErrorKind::TimedOut, 3),
            (io::ErrorKind::StorageFull, 1),
        ] {
            attempts = 0;
            assert_eq!(
                retry_write(|| {
                    attempts += 1;
                    Err(error.into())
                })
                .unwrap_err()
                .kind(),
                error
            );
            assert_eq!(attempts, expected);
        }
    }

    #[test]
    fn text_attachment_budget_counts_names_and_utf8_without_requiring_inline_text() {
        let mut msg = json!({"method":"prompt.start","params":{"taskId":"t","input":{
            "skills":[],"images":[],"files":[],"text":"","textAttachments":[{"name":"🌱","text":"x".repeat(1024*1024-4)}]
        }}});
        assert_eq!(validate(&msg), Some(""));
        msg["params"]["input"]["text"] = json!("x");
        assert!(validate(&msg).is_none());
        msg["params"]["input"]["textAttachments"][0] =
            json!({"name":"a","text":"b","path":"other"});
        assert!(validate(&msg).is_none());
    }

    #[test]
    fn plan_limits_apply_to_each_update_and_the_combined_state() {
        let mut plans = Plans::default();
        assert!(
            plans
                .update(&json!({"sessionUpdate":"plan","content":"x".repeat(256*1024)}))
                .is_none()
        );
        let update = |id| {
            json!({"sessionUpdate":"plan_update","plan":{
                "type":"markdown","planId":id,"content":"x".repeat(128*1024)
            }})
        };
        assert!(plans.update(&update("a")).is_some());
        assert!(plans.update(&update("a")).is_some());
        assert!(plans.update(&update("b")).is_none());
    }
}
