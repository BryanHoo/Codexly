//! 项目事件按宿主输出顺序编号。订阅者只持有变更通知，不为每条连接复制历史。
use crate::{task_activity::TaskActivityState, task_notification::Notifications};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};
use tokio::{
    sync::{Mutex, watch},
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Events(Arc<Mutex<Streams>>);

#[derive(Default)]
struct Streams {
    projects: HashMap<String, Stream>,
    bytes: usize,
}

impl Streams {
    // 所有产生新序号的路径都要计入总预算，包括定时冲刷和读取快照时的尾段。
    fn update<R>(&mut self, project: &str, action: impl FnOnce(&mut Stream) -> R) -> R {
        let stream = self.projects.entry(project.to_owned()).or_default();
        let previous = stream.bytes;
        let result = action(stream);
        self.bytes = self.bytes - previous + stream.bytes;
        while self.bytes > MAX_TOTAL_HISTORY_BYTES {
            // 优先回收已断开且最久未发布的项目。只删除前缀，保留活动、审批与会话水位，
            // 落后于窗口的客户端仍按 event_retention_exceeded 重新读取快照。
            let Some(oldest) = self
                .projects
                .values_mut()
                .filter(|stream| stream.bytes > 0)
                .min_by_key(|stream| (stream.changed.receiver_count() > 0, stream.last_published))
            else {
                break;
            };
            // 分批释放，避免预算刚满时每个增量都要遍历项目表。
            let target = oldest.bytes.saturating_sub(MAX_DELTA_BYTES);
            while oldest.bytes > target
                && let Some(event) = oldest.history.pop_front()
            {
                oldest.bytes -= event.len();
                self.bytes -= event.len();
            }
            if oldest.history.is_empty() {
                oldest.history = VecDeque::new();
            }
        }
        result
    }
}

struct Stream {
    activity: TaskActivityState,
    notifications: Notifications,
    session: String,
    sequence: u64,
    slow: u64,
    received: u64,
    published: u64,
    last_published: Instant,
    coalesced: u64,
    deadline: Option<Instant>,
    pending: Option<Value>,
    pending_bytes: usize,
    history: VecDeque<Arc<str>>,
    bytes: usize,
    changed: watch::Sender<u64>,
}
impl Default for Stream {
    fn default() -> Self {
        Self {
            // 浏览器夹具为 HTTP 快照指定了固定会话。仅测试二进制与之共享，防止错误触发重同步。
            #[cfg(feature = "e2e")]
            session: "e2e-session".to_owned(),
            #[cfg(not(feature = "e2e"))]
            session: uuid::Uuid::new_v4().to_string(),
            activity: TaskActivityState::default(),
            notifications: Notifications::default(),
            sequence: 0,
            slow: 0,
            received: 0,
            published: 0,
            last_published: Instant::now(),
            coalesced: 0,
            deadline: None,
            pending: None,
            pending_bytes: 0,
            history: VecDeque::new(),
            bytes: 0,
            changed: watch::channel(0).0,
        }
    }
}
#[derive(Default)]
pub struct Delivery {
    pub activity_changed: bool,
    pub notification: Option<Value>,
}

pub struct Replay {
    pub latest: u64,
    pub session: String,
    events: Vec<Arc<str>>,
    pub changed: watch::Receiver<u64>,
    pub reason: Option<&'static str>,
}
// 每个项目按事件 JSON 的 UTF-8 字节淘汰；数量上限额外约束小事件的索引和分配开销。
const MAX_HISTORY_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_HISTORY_BYTES: usize = 32 * 1024 * 1024;
const MAX_HISTORY_EVENTS: usize = 16 * 1024;
const MAX_FRAME_BYTES: usize = 512 * 1024;
const BATCH_START: &str = r#"{"type":"events.batch","version":3,"events":["#;
const BATCH_END: &str = "]}";

impl Replay {
    /// 同一流可能包含多个任务目录。仅在受限连接上提取信封，每批同一任务只鉴权一次。
    /// 必须保留连续的序号，不能改动共享历史，也不能让客户端把过滤当成丢包反复请求快照。
    pub async fn restrict<F>(&mut self, allowed: impl Fn(String) -> F)
    where
        F: std::future::Future<Output = bool>,
    {
        #[derive(serde::Deserialize)]
        struct Header {
            #[serde(rename = "taskId")]
            task: String,
        }
        let mut checked = HashMap::new();
        let floor = self.latest - self.events.len() as u64;
        for (index, event) in self.events.iter_mut().enumerate() {
            if let Ok(header) = serde_json::from_str::<Header>(event) {
                let grant = match checked.entry(header.task) {
                    std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        let permit = allowed(entry.key().clone()).await;
                        *entry.insert(permit)
                    }
                };
                if grant {
                    continue;
                }
            }
            *event = Arc::from(
                json!({
                    "type":"event.hidden","sessionId":self.session,"sequence":floor+index as u64+1
                })
                .to_string(),
            );
        }
    }

    // 锁外逐帧交付共享编码。早期 SDK 严格拒绝额外字段，仅对未声明能力的订阅剥离通知。
    pub fn frames(&mut self, notifications: bool) -> impl Iterator<Item = String> {
        let mut events = self
            .events
            .drain(..)
            .map(move |event| {
                if !notifications
                    && event.contains(r#""notification":"#)
                    && let Ok(mut value) = serde_json::from_str::<Value>(&event)
                    && let Some(object) = value.as_object_mut()
                    && object.remove("notification").is_some()
                {
                    return Arc::from(value.to_string());
                }
                event
            })
            .peekable();
        std::iter::from_fn(move || {
            let first = events.next()?;
            let mut frame =
                String::with_capacity(BATCH_START.len() + first.len() + BATCH_END.len());
            frame.push_str(BATCH_START);
            frame.push_str(&first);
            // 与协议 MAX_EVENT_BATCH_SIZE 一致，单条入库时已保证能独立成帧。
            for _ in 1..64 {
                let Some(next) = events.next_if(|event| {
                    frame.len() + 1 + event.len() + BATCH_END.len() <= MAX_FRAME_BYTES
                }) else {
                    break;
                };
                frame.push(',');
                frame.push_str(&next);
            }
            frame.push_str(BATCH_END);
            Some(frame)
        })
    }
}

// 给 512 KiB 帧中的信封和标识符留余量，按 JSON 转义后的上界限制拼接长度。
const MAX_DELTA_BYTES: usize = 256 * 1024;

fn delta_bytes(event: &Value) -> Option<usize> {
    match event["type"].as_str()? {
        "tool.progress" | "file_change.updated" => Some(0),
        "message.delta"
        | "plan.delta"
        | "command.output_delta"
        | "compaction.summary_delta"
        | "reasoning.delta" => {
            let text = event["payload"]["delta"].as_str()?;
            if text.len() > MAX_DELTA_BYTES {
                return None;
            }
            let bytes = text
                .bytes()
                .map(|b| match b {
                    0..=31 => 6,
                    b'"' | b'\\' => 2,
                    _ => 1,
                })
                .sum::<usize>();
            (bytes <= MAX_DELTA_BYTES).then_some(bytes)
        }
        _ => None,
    }
}

fn merge(previous: &mut Value, next: &mut Value) -> bool {
    if ["type", "taskId", "turnId", "itemId", "provider"]
        .iter()
        .any(|&key| previous[key] != next[key])
        || previous["payload"]["field"] != next["payload"]["field"]
        || previous["payload"]["sectionIndex"] != next["payload"]["sectionIndex"]
    {
        return false;
    }
    if matches!(
        next["type"].as_str(),
        Some("tool.progress" | "file_change.updated")
    ) {
        // 进度和文件列表是完整快照，只保留最新状态。
        *previous = next.take();
    } else if let Value::String(text) = &mut previous["payload"]["delta"]
        && let Some(delta) = next["payload"]["delta"].as_str()
    {
        text.push_str(delta);
    } else {
        return false;
    }
    true
}

impl Stream {
    fn checkpoint(&mut self, project: &str) -> Value {
        self.flush(project);
        self.deadline = None;
        json!({"sessionId":self.session,"sequence":self.sequence})
    }

    fn flush(&mut self, project: &str) {
        if let Some(event) = self.pending.take() {
            self.deliver(project, event);
        }
    }

    fn deliver(&mut self, project: &str, mut event: Value) -> Delivery {
        event["sessionId"] = json!(self.session);
        event["version"] = json!(2);
        event["timestamp"] = json!(jiff::Timestamp::now().to_string());
        // 只有后台可签发通知，不能把宿主提供的同名字段透传给浏览器或原生通道。
        let notification = self.notifications.classify(&event).map(|notice| {
            let task = event["taskId"].as_str().unwrap_or_default();
            let native = json!({"projectId":project,"taskId":task,"taskName":self.activity.task_name(task),"notification":notice});
            event["notification"] = json!(notice);
            native
        });
        self.sequence += 1;
        event["sequence"] = json!(self.sequence);
        let changed = self.activity.record(project, &event, self.sequence);
        // 重同步也会推进序号。只在事件实际发布时计数，重放和空序号都不重复计入。
        self.published += 1;
        self.last_published = Instant::now();
        if let Ok(encoded) = serde_json::to_string(&event)
            && BATCH_START.len() + encoded.len() + BATCH_END.len() <= MAX_FRAME_BYTES
        {
            self.bytes += encoded.len();
            self.history.push_back(Arc::from(encoded));
            while self.bytes > MAX_HISTORY_BYTES || self.history.len() > MAX_HISTORY_EVENTS {
                if let Some(old) = self.history.pop_front() {
                    self.bytes -= old.len()
                }
            }
        } else {
            // 编码失败或单帧超限形成缺口，要求所有落后的连接重新读取快照。
            self.history.clear();
            self.bytes = 0;
        }
        self.changed.send_replace(self.sequence);
        Delivery {
            activity_changed: changed,
            notification,
        }
    }
}

impl Events {
    pub async fn slow_client(&self, project: &str) {
        if let Some(stream) = self.0.lock().await.projects.get_mut(project) {
            stream.slow += 1;
        }
    }
    pub async fn metrics(&self) -> Value {
        let streams = self.0.lock().await;
        let projects: Vec<_> = streams
            .projects
            .iter()
            .map(|(id, s)| {
                json!({
                    "projectId": id,
                    "activeClients": s.changed.receiver_count(),
                    "backpressureSignals": s.slow,
                    "slowClientDisconnects": s.slow,
                    "coalescedEvents": s.coalesced,
                    "pendingDeltas": usize::from(s.pending.is_some()),
                    "providerEventsReceived": s.received,
                    "publishedEvents": s.published,
                    "retainedEvents": s.history.len(),
                    "retentionEvictions": s.published - s.history.len() as u64
                })
            })
            .collect();
        json!({"version":1,"projects":projects})
    }

    pub async fn publish(&self, project: &str, mut event: Value) -> Delivery {
        let Some(fields) = event.as_object_mut() else {
            return Delivery::default();
        };
        fields.remove("notification");
        self.0.lock().await.update(project, |stream| {
            stream.received += 1;
            if event.get("provider").is_none() {
                event["provider"] = json!("codex");
            }
            let Some(bytes) = delta_bytes(&event) else {
                // 终态、审批等必须立即交付，不能越过前面的增量。
                stream.flush(project);
                stream.deadline = None;
                return stream.deliver(project, event);
            };
            let now = Instant::now();
            if let Some(deadline) = stream.deadline.filter(|end| *end > now) {
                if let Some(previous) = stream.pending.as_mut() {
                    if stream.pending_bytes + bytes <= MAX_DELTA_BYTES
                        && merge(previous, &mut event)
                    {
                        stream.pending_bytes += bytes;
                        stream.coalesced += 1;
                        return Delivery::default();
                    }
                    // A-B-A 不能跨过 B 拼接。切换时立即发布旧尾段，复用本窗口的定时器。
                    stream.flush(project);
                } else {
                    let streams = Arc::downgrade(&self.0);
                    let id = project.to_owned();
                    tokio::spawn(async move {
                        tokio::time::sleep_until(deadline).await;
                        if let Some(streams) = streams.upgrade() {
                            let mut streams = streams.lock().await;
                            if streams
                                .projects
                                .get(&id)
                                .is_some_and(|s| s.deadline == Some(deadline))
                            {
                                streams.update(&id, |stream| {
                                    stream.flush(&id);
                                    stream.deadline = None;
                                });
                            }
                        }
                    });
                }
                stream.pending = Some(event);
                stream.pending_bytes = bytes;
                return Delivery::default();
            }
            // 首段零等待，只有同一窗口出现第二段才需要定时唤醒。
            stream.flush(project);
            stream.deadline = Some(now + Duration::from_millis(16));
            stream.deliver(project, event)
        })
    }
    pub async fn activities(&self) -> Value {
        let streams = self.0.lock().await;
        let mut data = vec![];
        for stream in streams.projects.values() {
            for (activity, sequence, version) in stream.activity.snapshot(stream.sequence) {
                let mut item = json!(activity);
                item["version"] = json!(version);
                item["checkpoint"] = json!({"sessionId":stream.session,"sequence":sequence});
                data.push(item);
            }
        }
        json!({"data":data})
    }
    pub async fn resolve_questions(&self, project: &str, task: &str, items: &[&str]) -> bool {
        let mut streams = self.0.lock().await;
        let Some(stream) = streams.projects.get_mut(project) else {
            return false;
        };
        let mut changed = false;
        for item in items {
            changed |= stream.activity.resolve_async_question(project, task, item);
        }
        changed
    }

    pub async fn acknowledge(&self, project: &str, task: &str, version: u64) -> bool {
        let mut streams = self.0.lock().await;
        let Some(stream) = streams.projects.get_mut(project) else {
            return false;
        };
        stream.activity.acknowledge_at(project, task, version)
    }
    pub async fn forget(&self, project: &str) {
        let mut streams = self.0.lock().await;
        if let Some(removed) = streams.projects.remove(project) {
            streams.bytes -= removed.bytes;
        }
    }
    // 读取快照与登记事件使用同一把锁。合并尾段先获得序号，快照和活动状态再共同确认水位。
    pub async fn observe_snapshot(&self, project: &str, snapshot: &Value) -> (Value, bool) {
        self.0.lock().await.update(project, |stream| {
            let checkpoint = stream.checkpoint(project);
            let changed =
                stream
                    .activity
                    .remember_task_snapshot(project, snapshot, stream.sequence);
            (checkpoint, changed)
        })
    }
    pub async fn checkpoint(&self, project: &str) -> Value {
        self.0
            .lock()
            .await
            .update(project, |stream| stream.checkpoint(project))
    }
    pub async fn invalidate(&self) {
        let mut streams = self.0.lock().await;
        streams.bytes = 0;
        for stream in streams.projects.values_mut() {
            // 留一个没有事件内容的序号，旧连接和重连均走现有的重同步协议。
            stream.pending = None;
            stream.deadline = None;
            stream.history = VecDeque::new();
            stream.bytes = 0;
            stream.sequence += 1;
            stream.changed.send_replace(stream.sequence);
        }
    }
    pub async fn replay(&self, project: &str, after: u64) -> Replay {
        self.read(project, after, true).await
    }

    // 在线订阅也通过重放窗口读取。首段唤醒订阅者时，不能提前截断仍在合并的尾段。
    pub async fn updates(&self, project: &str, after: u64) -> Replay {
        self.read(project, after, false).await
    }

    async fn read(&self, project: &str, after: u64, reconnect: bool) -> Replay {
        self.0.lock().await.update(project, |stream| {
            if reconnect && stream.pending.is_some() {
                stream.flush(project);
                stream.deadline = None;
            }
            let floor = stream.sequence - stream.history.len() as u64;
            let reason = if after > stream.sequence {
                Some("session_changed")
            } else if after < floor {
                Some("event_retention_exceeded")
            } else {
                None
            };
            let events = if reason.is_some() {
                vec![]
            } else {
                stream
                    .history
                    .iter()
                    .skip((after - floor) as usize)
                    .cloned()
                    .collect()
            };
            Replay {
                latest: stream.sequence,
                session: stream.session.clone(),
                events,
                changed: stream.changed.subscribe(),
                reason,
            }
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn replay_preserves_scope_and_detects_gaps() {
        let events = Events::default();
        let mut first = events.replay("a", 0).await;
        events.publish("a", json!({"type":"message.delta"})).await;
        first.changed.changed().await.unwrap();
        assert_eq!(events.replay("a", 0).await.events.len(), 1);
        let metrics = events.metrics().await;
        assert_eq!(metrics["projects"][0]["activeClients"], 1);
        assert_eq!(metrics["projects"][0]["publishedEvents"], 1);
        assert_eq!(metrics["projects"][0]["retainedEvents"], 1);
        assert_eq!(events.replay("b", 0).await.latest, 0);
        assert_eq!(events.replay("a", 2).await.reason, Some("session_changed"));
        events
            .publish("a", json!({"payload":"x".repeat(524288)}))
            .await;
        assert_eq!(
            events.replay("a", 1).await.reason,
            Some("event_retention_exceeded")
        );
    }
    #[tokio::test]
    async fn replay_budget_preserves_live_subscriptions_and_checkpoints() {
        let events = Events::default();
        let live = events.replay("0", 0).await;
        let payload = "a".repeat(128 * 1024);
        for id in 0..16 {
            for _ in 0..30 {
                events
                    .publish(
                        &id.to_string(),
                        json!({"type":"message.delta","payload":{"delta":payload}}),
                    )
                    .await;
            }
            events.checkpoint(&id.to_string()).await;
        }
        let mut bytes = 0;
        for id in 0..16 {
            let project = id.to_string();
            let checkpoint = events.checkpoint(&project).await;
            let sequence = checkpoint["sequence"].as_u64().unwrap();
            for after in 0..sequence {
                let replay = events.replay(&project, after).await;
                if replay.reason.is_none() {
                    bytes += replay.events.iter().map(|event| event.len()).sum::<usize>();
                    break;
                }
            }
        }
        assert!(bytes <= MAX_TOTAL_HISTORY_BYTES, "{bytes} retained bytes");
        let oldest = events.replay("1", 0).await;
        assert_eq!(oldest.reason, Some("event_retention_exceeded"));
        assert!(oldest.latest > 0);
        assert_eq!(events.replay("1", oldest.latest).await.reason, None);
        assert_eq!(events.replay("0", 0).await.session, live.session);
        assert_eq!(events.replay("0", 0).await.reason, None);
        assert_eq!(events.replay("15", 0).await.reason, None);
    }

    #[tokio::test]
    async fn notifications_are_projected_once_and_follow_event_permissions() {
        let events = Events::default();
        let input = json!({"type":"pending_request.created","taskId":"a","payload":{"request":{"requestId":"r","type":"command","command":"secret"}}});
        let delivery = events.publish("p", input).await;
        let native = delivery.notification.unwrap();
        assert_eq!(
            native["notification"],
            json!({"kind":"waitingApproval","identity":"r"})
        );
        assert!(!native.to_string().contains("secret"));
        let mut restricted = events.replay("p", 0).await;
        restricted.restrict(|_| async { false }).await;
        let hidden = decode(&restricted.frames(true).next().unwrap());
        assert_eq!(
            hidden["events"][0],
            json!({"type":"event.hidden","sequence":1,"sessionId":restricted.session})
        );
        let mut spoofed = delta("text");
        spoofed["notification"] = json!({"kind":"completed"});
        assert!(events.publish("p", spoofed).await.notification.is_none());
        let mut replay = events.replay("p", 0).await;
        let visible = decode(&replay.frames(true).next().unwrap());
        assert_eq!(visible["events"][0]["notification"], native["notification"]);
        assert!(visible["events"][1].get("notification").is_none());
    }

    #[tokio::test]
    async fn tool_approval_and_input_survive_recovery_and_settle_independently() {
        let events = Events::default();
        let approval = json!({"type":"tool_approval","requestId":"a","status":"pending"});
        let input = json!({"type":"user_input","requestId":"q","status":"pending"});
        let event = |kind: &str, request: &Value| json!({"type":kind,"taskId":"t","payload":{"request":request}});
        let delivery = events
            .publish("p", event("pending_request.created", &approval))
            .await;
        assert_eq!(
            delivery.notification.unwrap()["notification"]["kind"],
            "waitingApproval"
        );
        assert_eq!(
            events.activities().await["data"][0]["requiresApproval"],
            true
        );

        let restored = Events::default();
        let snapshot =
            json!({"id":"t","title":"t","status":"running","pendingRequests":[approval,input]});
        restored.observe_snapshot("p", &snapshot).await;
        assert_eq!(
            restored.activities().await["data"][0]["requiresApproval"],
            true
        );
        let mut resolved = approval;
        resolved["status"] = json!("resolved");
        restored
            .publish("p", event("pending_request.resolved", &resolved))
            .await;
        let page = restored.activities().await;
        assert_eq!(page["data"][0]["status"], "waiting");
        assert_eq!(page["data"][0]["requiresApproval"], false);
        let mut expired = input;
        expired["status"] = json!("expired");
        restored
            .publish("p", event("pending_request.expired", &expired))
            .await;
        assert_eq!(restored.activities().await["data"][0]["status"], "running");
    }

    #[tokio::test]
    async fn recovered_questions_do_not_consume_the_same_reply_twice() {
        let events = Events::default();
        let question = |id: &str| json!({"id":id,"type":"message","role":"assistant","questions":[{"title":"范围"}]});
        let answer = json!({"id":"u","type":"message","role":"user","text":"范围\n当前文件"});
        let read = |turn: &str, items: Value| json!({"id":"t","status":"running","title":"任务","turns":[{"status":"running","id":turn,"items":items}]});
        let snapshot = read("one", json!([question("a"), answer, question("b")]));
        assert!(events.observe_snapshot("p", &snapshot).await.1);
        assert!(!events.observe_snapshot("p", &snapshot).await.1);
        assert_eq!(events.activities().await["data"][0]["status"], "waiting");
        assert!(events.resolve_questions("p", "t", &["b"]).await);
        assert!(!events.observe_snapshot("p", &snapshot).await.1);
        assert_eq!(events.activities().await["data"][0]["status"], "running");
        let next = read("two", json!([question("a")]));
        assert!(events.observe_snapshot("p", &next).await.1);
        assert_eq!(events.activities().await["data"][0]["status"], "waiting");
        assert!(
            events
                .observe_snapshot("p", &read("two", json!([answer])))
                .await
                .1
        );
        assert_eq!(events.activities().await["data"][0]["status"], "running");
    }

    #[tokio::test]
    async fn snapshot_from_next_turn_clears_a_question_received_only_by_event() {
        let events = Events::default();
        let ask = json!({"type":"item.completed","taskId":"t","turnId":"old","payload":{"item":{"type":"message","role":"assistant","id":"q","questions":[{"title":"范围"}]}}});
        events.publish("p", ask.clone()).await;
        assert_eq!(events.activities().await["data"][0]["status"], "waiting");
        let read = json!({"id":"t","title":"标题","status":"running","turns":[{"id":"new","status":"running","items":[]}]});
        assert!(events.observe_snapshot("p", &read).await.1);
        events.publish("p", ask).await;
        let page = events.activities().await;
        assert_eq!(page["data"][0]["status"], "running");
        assert_eq!(page["data"][0]["taskName"], "标题");
    }

    #[tokio::test]
    async fn acknowledgement_is_bound_to_a_single_terminal_across_daemon_restarts() {
        let complete = json!({"type":"turn.completed","taskId":"t","turnId":"one","payload":{"turn":{"status":"completed"}}});
        let old = Events::default();
        old.publish("p", complete.clone()).await;
        let stale = old.activities().await["data"][0]["version"]
            .as_u64()
            .unwrap();
        let restarted = Events::default();
        restarted.publish("p", complete).await;
        assert!(!restarted.acknowledge("p", "t", stale).await);
        let current = restarted.activities().await["data"][0]["version"]
            .as_u64()
            .unwrap();
        assert!((1..=9_007_199_254_740_991).contains(&current));
        assert!(restarted.acknowledge("p", "t", current).await);
    }

    #[tokio::test]
    async fn snapshot_terminal_is_stable_until_another_turn_even_without_project_events() {
        let events = Events::default();
        let task = |status: &str| json!({"id":"t","title":"t","status":status,"turns":[]});
        events.observe_snapshot("p", &task("running")).await;
        events.observe_snapshot("p", &task("idle")).await;
        let first = events.activities().await["data"][0].clone();
        events
            .publish("p", json!({"type":"queue.changed","taskId":"another"}))
            .await;
        events
            .publish("p", json!({"type":"queue.changed","taskId":"another"}))
            .await;
        assert_eq!(events.activities().await["data"][0], first);
        events.observe_snapshot("p", &task("running")).await;
        events.observe_snapshot("p", &task("idle")).await;
        let second = events.activities().await["data"][0]["version"]
            .as_u64()
            .unwrap();
        events.observe_snapshot("p", &task("running")).await;
        events.observe_snapshot("p", &task("idle")).await;
        assert!(!events.acknowledge("p", "t", second).await);
    }

    #[tokio::test]
    async fn late_ack_cannot_dismiss_a_new_turn_or_a_live_approval() {
        let events = Events::default();
        let complete = |id: &str| json!({"type":"turn.completed","taskId":"t","turnId":id,"payload":{"turn":{"status":"completed"}}});
        events.publish("p", complete("one")).await;
        let first = events.activities().await["data"][0]["version"]
            .as_u64()
            .unwrap();
        let read = json!({"id":"t","title":"t","status":"running","pendingRequests":[{"requestId":"r","type":"command_approval"}]});
        assert!(events.observe_snapshot("p", &read).await.1);
        assert_eq!(
            events.activities().await["data"][0]["requiresApproval"],
            true
        );
        assert!(!events.acknowledge("p", "t", first).await);
        events.publish("p", complete("two")).await;
        assert!(!events.acknowledge("p", "t", first).await);
        let second = events.activities().await["data"][0]["version"]
            .as_u64()
            .unwrap();
        assert!(events.acknowledge("p", "t", second).await);
        assert_eq!(events.activities().await["data"], json!([]));
    }

    fn delta(text: &str) -> Value {
        json!({"type":"message.delta","itemId":"i","taskId":"t","turnId":"r","payload":{"delta":text}})
    }

    fn decode(frame: &str) -> Value {
        serde_json::from_str(frame).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn burst_preserves_all_text_and_checkpoint() {
        let events = Events::default();
        let budget: Value =
            serde_json::from_str(include_str!("../../../tests/performance-budgets.json")).unwrap();
        let count = budget["delta"]["serverEvents"].as_u64().unwrap();
        let input = delta("x");
        // 冻结调度时钟模拟同一窗口内的同步突发，耗时仍用真实时钟测量。
        let start = std::time::Instant::now();
        for _ in 0..count {
            events.publish("a", input.clone()).await;
        }
        let checkpoint = events.checkpoint("a").await;
        let elapsed = start.elapsed();
        eprintln!("{count} deltas in {elapsed:?}, checkpoint {checkpoint}");
        assert_eq!(checkpoint["sequence"], 2);
        let replay = events.replay("a", 0).await;
        assert_eq!(replay.events.len(), 2);
        assert_eq!(decode(&replay.events[0])["payload"]["delta"], "x");
        assert_eq!(
            decode(&replay.events[1])["payload"]["delta"],
            "x".repeat(count as usize - 1)
        );
        let metrics = &events.metrics().await["projects"][0];
        assert_eq!(metrics["providerEventsReceived"], count);
        assert_eq!(metrics["publishedEvents"], 2);
        assert_eq!(metrics["coalescedEvents"], count - 2);
        assert_eq!(metrics["pendingDeltas"], 0);
        if !cfg!(debug_assertions) {
            assert!(
                elapsed.as_millis()
                    < budget["delta"]["maxServerPublishMs"].as_u64().unwrap() as u128
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn idle_tail_wakes_subscribers_without_another_event() {
        let events = Events::default();
        let mut first = events.replay("a", 0).await;
        events.publish("a", delta("你")).await;
        first.changed.changed().await.unwrap();
        assert_eq!(
            decode(&events.replay("a", 0).await.events[0])["payload"]["delta"],
            "你"
        );
        events.publish("a", delta("好")).await;
        events.publish("a", delta("，")).await;
        assert_eq!(events.updates("a", 0).await.latest, 1);
        let pending = &events.metrics().await["projects"][0];
        assert_eq!(pending["providerEventsReceived"], 3);
        assert_eq!(pending["publishedEvents"], 1);
        assert_eq!(pending["coalescedEvents"], 1);
        assert_eq!(pending["pendingDeltas"], 1);
        tokio::time::timeout(
            std::time::Duration::from_millis(20),
            first.changed.changed(),
        )
        .await
        .unwrap()
        .unwrap();
        let tail = events.replay("a", 1).await;
        assert_eq!(tail.latest, 2);
        let flushed = &events.metrics().await["projects"][0];
        assert_eq!(flushed["publishedEvents"], 2);
        assert_eq!(flushed["pendingDeltas"], 0);
        assert_eq!(decode(&tail.events[0])["payload"]["delta"], "好，");
    }

    #[tokio::test(start_paused = true)]
    async fn only_adjacent_matching_items_merge_before_terminal_events() {
        let events = Events::default();
        let mut other = delta("B");
        other["itemId"] = json!("other");
        for event in [
            delta("first"),
            delta("A"),
            other,
            delta("A"),
            delta("2"),
            json!({"type":"turn.completed"}),
        ] {
            events.publish("a", event).await;
        }
        let replay = events.replay("a", 0).await;
        let frames: Vec<_> = replay.events.iter().map(|f| decode(f)).collect();
        assert_eq!(
            frames
                .iter()
                .filter_map(|e| e["payload"]["delta"].as_str())
                .collect::<Vec<_>>(),
            ["first", "A", "B", "A2"]
        );
        assert_eq!(frames[4]["type"], "turn.completed");
        assert_eq!(frames[4]["sequence"], 5);
    }

    #[tokio::test(start_paused = true)]
    async fn replay_keeps_reasoning_sections_and_latest_progress() {
        let events = Events::default();
        let reasoning = |section, text: &str| json!({"type":"reasoning.delta","taskId":"t","turnId":"r","itemId":"i","payload":{"field":"summary","sectionIndex":section,"delta":text}});
        let progress = |text: &str| json!({"type":"tool.progress","itemId":"p","taskId":"t","turnId":"r","payload":{"message":text}});
        for event in [
            delta("first"),
            reasoning(0, "a"),
            reasoning(1, "b"),
            reasoning(1, "c"),
            progress("1"),
            progress("2"),
        ] {
            events.publish("a", event).await;
        }
        let replay = events.replay("a", 1).await;
        assert_eq!(replay.latest, 4);
        assert_eq!(decode(&replay.events[0])["payload"]["delta"], "a");
        assert_eq!(decode(&replay.events[1])["payload"]["delta"], "bc");
        assert_eq!(decode(&replay.events[2])["payload"]["message"], "2");
    }

    #[tokio::test(start_paused = true)]
    async fn large_escaped_deltas_stay_replayable_and_invalidation_discards_tail() {
        let events = Events::default();
        let text = "\u{0001}".repeat(50_000);
        events.publish("a", delta("first")).await;
        for _ in 0..2 {
            events.publish("a", delta(&text)).await;
        }
        let replay = events.replay("a", 1).await;
        assert_eq!(replay.events.len(), 2);
        for frame in replay.events {
            assert_eq!(decode(&frame)["payload"]["delta"], text);
        }
        events.publish("a", delta("before")).await;
        events.publish("a", delta("stale")).await;
        events.invalidate().await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            events.replay("a", 4).await.reason,
            Some("event_retention_exceeded")
        );
        assert_eq!(events.replay("a", 5).await.latest, 5);
    }

    #[tokio::test]
    async fn reconnect_replays_thirty_seconds_of_small_independent_events() {
        let events = Events::default();
        for i in 0..15_000 {
            events
                .publish(
                    "p",
                    json!({"type":"task.removed","taskId":i.to_string(),"payload":{"reason":"deleted"}}),
                )
                .await;
        }
        let mut replay = events.replay("p", 0).await;
        assert_eq!(replay.reason, None);
        assert_eq!(replay.latest, 15_000);
        let mut sequence = 0;
        let mut batches = 0;
        for frame in replay.frames(true) {
            let batch = decode(&frame);
            assert_eq!(batch["type"], "events.batch");
            assert_eq!(batch["version"], 3);
            let items = batch["events"].as_array().unwrap();
            assert!((1..=64).contains(&items.len()));
            for item in items {
                sequence += 1;
                assert_eq!(item["sequence"], sequence);
            }
            batches += 1;
        }
        assert_eq!(sequence, 15_000);
        assert_eq!(batches, 235);
        for _ in 15_000..=MAX_HISTORY_EVENTS {
            events
                .publish(
                    "p",
                    json!({"type":"task.removed","taskId":"x","payload":{"reason":"deleted"}}),
                )
                .await;
        }
        assert_eq!(
            events.replay("p", 0).await.reason,
            Some("event_retention_exceeded")
        );
        assert_eq!(events.replay("p", 1).await.events.len(), MAX_HISTORY_EVENTS);
    }

    #[tokio::test]
    async fn byte_budget_evicts_oldest_and_splits_large_batches() {
        let events = Events::default();
        let payload = "你".repeat(100_000);
        for _ in 0..14 {
            events.publish("a", json!({"payload":payload})).await;
        }
        assert_eq!(
            events.replay("a", 0).await.reason,
            Some("event_retention_exceeded")
        );
        let mut replay = events.replay("a", 1).await;
        assert_eq!(replay.reason, None);
        assert_eq!(
            replay
                .frames(true)
                .inspect(|f| assert!(f.len() <= MAX_FRAME_BYTES))
                .count(),
            13
        );
    }
}
