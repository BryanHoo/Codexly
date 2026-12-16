//! 项目事件按宿主输出顺序编号。订阅者只持有变更通知，不为每条连接复制历史。
use crate::{
    runtime::AgentEvent,
    task_activity::{TaskActivityState, is_approval_request_type},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
};
use tokio::sync::{Mutex, watch};

/// 两种传输都在实际投递前分配序号，并在同一临界区更新活动投影。
/// IPC 在合并增量之后调用，Web 在写入重放窗口之前调用。
pub fn apply_delivery(
    project: &str,
    sequence: &mut u64,
    activity: &mut TaskActivityState,
    event: &mut AgentEvent,
    viewed: bool,
) -> bool {
    *sequence += 1;
    event.set_sequence(*sequence);
    activity.apply_event_for_viewed_task(project, event, viewed)
}

#[derive(Default)]
pub struct Events(Mutex<HashMap<String, Stream>>);
struct Stream {
    activity: TaskActivityState,
    session: String,
    sequence: u64,
    slow: u64,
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
            sequence: 0,
            slow: 0,
            history: VecDeque::new(),
            bytes: 0,
            changed: watch::channel(0).0,
        }
    }
}
pub struct Replay {
    pub latest: u64,
    pub session: String,
    pub frames: Vec<Arc<str>>,
    pub changed: watch::Receiver<u64>,
    pub reason: Option<&'static str>,
}
impl Events {
    pub async fn slow_client(&self, project: &str) {
        if let Some(stream) = self.0.lock().await.get_mut(project) {
            stream.slow += 1;
        }
    }
    pub async fn metrics(&self) -> Value {
        let streams = self.0.lock().await;
        // 当前一条输入对应一帧，不合并增量，慢客户端仅在发送超时时丢弃。
        let projects:Vec<_>=streams.iter().map(|(id,s)|json!({"projectId":id,"activeClients":s.changed.receiver_count(),"backpressureSignals":s.slow,"coalescedEvents":0,"pendingDeltas":0,"providerEventsReceived":s.sequence,"publishedEvents":s.sequence,"retainedEvents":s.history.len(),"retentionEvictions":s.sequence-s.history.len() as u64,"slowClientDisconnects":s.slow})).collect();
        json!({"version":1,"projects":projects})
    }

    pub async fn publish(&self, project: &str, mut event: Value) -> bool {
        if !event.is_object() {
            return false;
        }
        let mut streams = self.0.lock().await;
        let stream = streams.entry(project.to_owned()).or_default();
        event["sessionId"] = json!(stream.session);
        event["version"] = json!(2);
        event["timestamp"] = json!(jiff::Timestamp::now().to_string());
        if event.get("provider").is_none() {
            event["provider"] = json!("codex")
        }
        let mut event = AgentEvent::Json(event);
        let changed = apply_delivery(
            project,
            &mut stream.sequence,
            &mut stream.activity,
            &mut event,
            false,
        );
        let frame = json!({"type":"events.batch","version":3,"events":[event]}).to_string();
        if frame.len() > 512 * 1024 {
            // 单帧超限形成缺口，要求所有落后的连接重新读取快照。
            stream.history.clear();
            stream.bytes = 0;
        } else {
            stream.bytes += frame.len();
            stream.history.push_back(Arc::from(frame));
            while stream.bytes > 4 * 1024 * 1024 || stream.history.len() > 1024 {
                if let Some(old) = stream.history.pop_front() {
                    stream.bytes -= old.len()
                }
            }
        }
        stream.changed.send_replace(stream.sequence);
        changed
    }
    pub async fn activities(&self) -> Value {
        let streams = self.0.lock().await;
        let mut data = vec![];
        for stream in streams.values() {
            for activity in stream.activity.snapshot() {
                let sequence = activity.terminal_sequence.unwrap_or(stream.sequence);
                let mut item = json!(activity);
                item["version"] = json!(sequence.max(1));
                item["checkpoint"] = json!({"sessionId":stream.session,"sequence":sequence});
                data.push(item);
            }
        }
        json!({"data":data})
    }
    pub async fn acknowledge(&self, project: &str, task: &str, version: u64) -> bool {
        let mut streams = self.0.lock().await;
        let Some(stream) = streams.get_mut(project) else {
            return false;
        };
        // 无终态序号时只接受当前水位，过期页面不能清除随后到达的完成通知。
        if !stream.activity.snapshot().iter().any(|a| {
            a.task_id == task && a.terminal_sequence.unwrap_or(stream.sequence).max(1) == version
        }) {
            return false;
        }
        stream.activity.acknowledge_at(project, task, Some(version))
    }
    pub async fn forget(&self, project: &str) {
        self.0.lock().await.remove(project);
    }
    pub async fn observe_snapshot(&self, project: &str, snapshot: &Value) {
        let (Some(id), Some(title), Some(status)) = (
            snapshot["id"].as_str(),
            snapshot["title"].as_str(),
            snapshot["status"].as_str(),
        ) else {
            return;
        };
        let pending = snapshot["pendingRequests"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|r| {
                Some((
                    r["requestId"].as_str()?.to_owned(),
                    is_approval_request_type(r["type"].as_str()?),
                ))
            })
            .collect();
        let started = snapshot["turns"]
            .as_array()
            .and_then(|turns| turns.iter().rev().find(|t| t["status"] == "running"))
            .and_then(|t| t["startedAt"].as_str());
        self.0
            .lock()
            .await
            .entry(project.to_owned())
            .or_default()
            .activity
            .remember_task_snapshot(project, id, title, status, pending, started);
    }
    pub async fn checkpoint(&self, project: &str) -> Value {
        let mut streams = self.0.lock().await;
        let stream = streams.entry(project.to_owned()).or_default();
        json!({"sessionId":stream.session,"sequence":stream.sequence})
    }
    pub async fn invalidate(&self) {
        for stream in self.0.lock().await.values_mut() {
            // 留一个没有事件内容的序号，旧连接和重连均走现有的重同步协议。
            stream.history.clear();
            stream.bytes = 0;
            stream.sequence += 1;
            stream.changed.send_replace(stream.sequence);
        }
    }
    pub async fn replay(&self, project: &str, after: u64) -> Replay {
        let mut streams = self.0.lock().await;
        let stream = streams.entry(project.to_owned()).or_default();
        let floor = stream.sequence - stream.history.len() as u64;
        let reason = if after > stream.sequence {
            Some("session_changed")
        } else if after < floor {
            Some("event_retention_exceeded")
        } else {
            None
        };
        let frames = if reason.is_some() {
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
            frames,
            changed: stream.changed.subscribe(),
            reason,
        }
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
        assert_eq!(events.replay("a", 0).await.frames.len(), 1);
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
}
