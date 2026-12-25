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
    if count > 1500 {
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
        for config in ["initialConfig", "configOverrides"] {
            if p.get(config)
                .is_some_and(|v| !crate::agents::valid_values(v))
            {
                return None;
            }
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
    let mut temp = NamedTempFile::new_in(dir).ok()?;
    serde_json::to_writer(&mut temp, head).ok()?;
    temp.as_file().sync_all().ok()?;
    temp.persist(dir.join("current")).ok()?;
    Some(())
}

// 在持有历史写锁时确认已提交边界。上次中断或回放留下的缺口不能被新回合掩盖。
fn prepare(dir: &Path, key: &str, task: &Value, mut head: Value) -> Option<Value> {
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

fn append(
    dir: &Path,
    mut head: Value,
    turn: &Value,
    fingerprint: String,
    native: Option<String>,
) -> Option<()> {
    if read_head(dir)? != head {
        return None;
    }
    let (generation, end) = pointer(&head)?;
    let path = dir.join(format!("{generation}.jsonl"));
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() < end {
        return None;
    }
    let mut entry = json!({"version":2,"turn":turn,"replayFingerprint":fingerprint});
    if let Some(native) = native {
        entry["acpMessageId"] = Value::String(native);
    }
    let mut data = serde_json::to_vec(&entry).ok()?;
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
        self.content(projection, Some(card), &patch)?;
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
        let mut event = json!({"provider":self.provider,"type":kind,"taskId":self.task,"turnId":self.id,"payload":payload});
        if let Some(id) = item {
            event["itemId"] = id.clone();
        }
        json!({"projectId":self.project,"event":event})
    }

    fn emit(&self, kind: &str, item: Option<&Value>, payload: Value) -> Option<()> {
        self.host.send(self.frame(kind, item, payload)).ok()
    }

    fn item(&self, kind: &str, item: &Value) -> Option<()> {
        let mut payload = json!({"item":item});
        public_title(&mut payload["item"])?;
        self.emit(kind, Some(&item["id"]), payload)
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
            _ => self.content(projection, None, u),
        }
    }
    fn content(&self, projection: &mut Projection, card: Option<&Value>, u: &Value) -> Option<()> {
        projection.items.content(
            card,
            u,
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

async fn save(
    events: &Events<'_>,
    dir: PathBuf,
    head: Value,
    mut turn: Value,
    mut items: replay::items::Items,
) -> Option<Value> {
    let native = items.native_user.take();
    let mut overflow = std::mem::take(&mut items.overflow);

    let interrupted = turn["status"] == "interrupted";
    let entries = turn["items"].as_array_mut()?;
    entries.extend(items.into_values());
    for item in entries {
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
                && let Some(text) = events.host.views.outputs.finish(id, None)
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
        events.item("item.completed", item)?;
        item.as_object_mut()?.shift_remove("liveOutputId");
    }
    let task_id = events.task.to_owned();
    tokio::task::spawn_blocking(move || {
        // 用原始工具字段计算指纹。附件先落盘，历史头发布失败时由 Publication 撤销新增文件。
        let mut pending = attachments::Pending::new(&dir, task_id);
        let fingerprint =
            overflow.materialize(turn["items"].as_array_mut()?, &mut pending, true)??;
        steering::split_users(&mut turn, &mut pending)?;
        let publication = pending.publish(true)?;
        if turn["items"]
            .as_array()?
            .iter()
            .any(|v| v["role"] == "user" && v.get("attachments").is_some())
        {
            cache::preserve_inputs(&dir)?;
        }
        append(&dir, head, &turn, fingerprint, native)?;
        publication.commit();
        public_titles(&mut turn)?;
        Some(turn)
    })
    .await
    .ok()?
}

pub(in crate::task) async fn start<'a>(
    host: &Host,
    entry: &'a tokio::sync::Mutex<views::View>,
    guard: &mut Option<tokio::sync::MutexGuard<'a, views::View>>,
    message: &Value,
    cancel: &CancellationToken,
    delivery: Option<&mut queue::Delivery>,
) -> Option<Value> {
    let view = guard.as_deref_mut()?;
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
    if !held {
        return None;
    }
    private_directory(dir.parent()?).await.ok()?;
    if private_directory(&dir).await.ok()? != dir
        || metadata(host, scope, id, cancel).await? != task
    {
        return None;
    }
    restore_evicted(host, view, scope, &task, &key, &dir, cancel).await?;
    let params = &message["params"];
    let first =
        params.get("initialConfig").is_some() || params.get("continuationSourceTaskId").is_some();
    if first {
        let path = dir.clone();
        if !tokio::task::spawn_blocking(move || {
            read_head(&path).is_some_and(|head| continuation::empty(&path, &head))
        })
        .await
        .ok()?
        {
            return None;
        }
    }
    // 创建分支后可能直接发送，须先用新会话校准来源快照，避免向旧消息标识追加正文。
    if task["sessionId"].is_string() {
        let path = dir.clone();
        let head = tokio::task::spawn_blocking(move || read_head(&path))
            .await
            .ok()??;
        if head["forkSnapshot"] == true {
            view.close_session().await;
            replay::load(host, scope, &task, &key, &dir, cancel, (head, None)).await?;
        }
    }
    let context = continuation::prepare(host, scope, &task, params, &dir, cancel).await?;
    // 首次创建或 pending 恢复通过短连接完成。仅初始化成功后才在常驻连接发送一次。
    let mut retried = false;
    let mut options = loop {
        let restore = Restore::Config {
            directories: message["params"]["input"].get("directories"),
            change: None,
            state: false,
            slot: Some(&mut view.live),
        };
        let (options, bound) = host
            .agents
            .restore_session(host, &task, &key, &cwd, cancel, restore)
            .await
            .ok()?;
        if let Some(bound) = bound {
            task = bound;
        }
        if view.live.is_some() {
            break options;
        }
        if retried {
            return None;
        }
        retried = true;
        let current = metadata(host, scope, id, cancel).await?;
        if task != current {
            return None;
        }
    };
    if !message["params"]["input"]["images"].as_array()?.is_empty()
        && !view.live.as_ref()?.supports_images()
    {
        return None;
    }
    if let Some(model) = message["params"]["options"].get("model")
        && !options.as_array()?.iter().any(|o| {
            (o["category"] == "model" || o["id"] == "model") && o["currentValue"] == *model
        })
    {
        return None;
    }
    // 与同连接的后台写入串行。前台仍在提交时，后台可以消费事件和答复请求。
    let background = view.live.as_ref()?.background.clone();
    let mut writing = Some(background.writing.lock().await);
    background
        .finish(host, &scope["id"], id, &dir, false)
        .await?;
    let lock = format!("history:{}", project_path(&dir));
    let owner = Catalog::claim(host, &lock).await.ok()??;
    let events = Events {
        host,
        project: &scope["id"],
        task: id,
        provider: task["provider"].as_str()?,
        id: Uuid::new_v4().to_string(),
    };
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
        publication.commit();
        if let Some(dir)=retained{let _=dir.keep();}
        submitted=true;
        use crate::agents::{Prompt,PromptEvent};
        let control=std::rc::Rc::new(interaction::Active::new(scope["id"].as_str()?,id,events.provider,view.live.as_ref()?.opened.clone()));
        host.views.submitted(&control,&message["params"]);
        host.views.active.borrow_mut().insert(events.id.clone(),control.clone());
        let (tx,mut rx)=tokio::sync::mpsc::channel(1);
        let mut plans=Plans::default();
        control.projection.borrow_mut().turn=turn;
        view.running=Some(control.clone());
        // 回合继续持有历史写锁、缓存租约和常驻连接。只让出视图锁供其他页面订阅和读快照。
        let prompt=Prompt{blocks,output:tx,interrupt:control.interrupt.clone()};
        let response=view.live.as_ref()?.prompt(prompt);
        drop(guard.take());
        let mut valid=true;
        // 提交后取消等待不等于撤回发送。消费完所有已接收通知才允许提交终态。
        let consume=async {
            while let Some(update)=rx.recv().await {
                match update {
                    PromptEvent::Child(card,u,idle)=>{
                        if valid {valid=events.content(&mut control.projection.borrow_mut(),Some(&card),&u).is_some();}
                        if idle {control.expire(host,|view|view["acpSubagent"]["sessionId"]==card["sessionId"]);}
                    }
                    PromptEvent::Update(u)=>if valid {valid=events.update(&mut plans,&mut control.projection.borrow_mut(),&u).is_some();},
                    PromptEvent::Interaction(p,child,name,reply)=>control.ask(&events,&p,child.as_deref(),name.as_deref(),*reply),
                    PromptEvent::Flush=>(),
                    PromptEvent::Withdraw=>control.expire(host,|_|false),
                    PromptEvent::Interrupted=>{control.sent.cancel();control.expire(host,|_|true);}
                }
                // 用户回显和状态通知不代表 Agent 已开始回复。没有输出时等成功终态再触发。
                if valid && title.is_some() && control.projection.borrow().items.values().any(|i| i["role"]!="user")
                    && let Some(job)=title.take(){
                    let _=host.titles.try_send(job);
                }
            }
        };
        let (response,())=tokio::join!(response,consume);
        host.views.active.borrow_mut().remove(&events.id);
        control.sent.cancel();
        control.expire(host,|_|true);
        let mut locked=entry.lock().await;
        locked.running=None;
        *guard=Some(locked);
        control.finished.cancel();
        let Projection{mut turn,mut items,..}=control.projection.take();
        turn["completedAt"]=json!(jiff::Timestamp::now().to_string());
        if let Ok(reason)=response && valid {
            let status=if reason=="end_turn"||reason=="refusal"{"completed"}else{"interrupted"};
            if status=="completed" && let Some(job)=title {
                let _=host.titles.try_send(job);
            }
            turn["status"]=json!(status);
            turn["stopReason"]=reason;
        }else{
            turn["status"]=json!("failed");
            turn["error"]=json!("Agent 回合未能完整执行");
        }
        items.overflow.user_anchor=user_anchor;
        let saved=save(&events,dir,head,turn,items).await?;
        host.call("task.patch",patch("idle")).await?;
        active=false;
        Some(events.frame("turn.completed",None,json!({"turn":saved})))
    }.await;
    if active {
        host.call(
            "task.patch",
            json!({"id":id,"status":"idle","sessionId":task["sessionId"]}),
        )
        .await;
    }
    Catalog::release(host, &lock, &owner).await.ok();
    submitted.then(||result.unwrap_or_else(||events.frame("provider.error",None,json!({"code":"internal_error","message":"回合保存失败，请重新加载任务","willRetry":false}))))
}

#[cfg(test)]
mod tests {
    use super::*;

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
