use super::{CONTROL_REQUESTS, MAX_REQUESTS, is_control};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// 只有显式允许取消的操作才能在客户端断开后向宿主发送取消帧，避免误撤销已接受的写入。
pub(super) fn cancel_on_drop(method: &str) -> bool {
    matches!(
        method,
        "agent.authenticate"
            | "agent.inspect"
            | "agent.quota"
            | "agents.list"
            | "agents.progress"
            | "settings.read"
            | "settings.preview"
            | "settings.cache.read"
            | "settings.cache.refresh"
            | "settings.snapshot.read"
            | "settings.snapshot.refresh"
            | "catalog.import"
            | "providers.list"
            | "application.generate"
            | "search.occurrences"
            | "attachment.export"
            | "task.read"
            | "session.config.read"
            | "session.state.read"
            | "queue.list"
    )
}
pub(super) struct RequestSlot {
    _request: OwnedSemaphorePermit,
    _reader: Option<OwnedSemaphorePermit>,
}

pub(super) struct Admission {
    readers: Arc<Semaphore>,
    attachments: Arc<Semaphore>,
    requests: Arc<Semaphore>,
    controls: Arc<Semaphore>,
}
impl Default for Admission {
    fn default() -> Self {
        let cores = std::thread::available_parallelism().map_or(1, usize::from);
        Self {
            readers: Arc::new(Semaphore::new(MAX_REQUESTS / 2)),
            attachments: Arc::new(Semaphore::new(
                cores.saturating_sub(1).clamp(2, MAX_REQUESTS / 4),
            )),
            requests: Arc::new(Semaphore::new(MAX_REQUESTS)),
            controls: Arc::new(Semaphore::new(CONTROL_REQUESTS)),
        }
    }
}
impl Admission {
    pub(super) async fn slot(
        &self,
        request: &Value,
    ) -> Result<RequestSlot, tokio::sync::AcquireError> {
        // 先等各自的许可再占普通名额。日志长轮询和附件读盘相互独立，
        // 两者都繁忙时仍为任务发送、切换和其他操作保留至少四分之一的通道。
        let reader = match request["method"].as_str() {
            Some("command-output.read") => Some(self.readers.clone().acquire_owned().await?),
            Some("attachment.export") => Some(self.attachments.clone().acquire_owned().await?),
            _ => None,
        };
        let slots = if is_control(&request["method"]) {
            &self.controls
        } else {
            &self.requests
        };
        Ok(RequestSlot {
            _request: slots.clone().acquire_owned().await?,
            _reader: reader,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;
    use tokio::time::timeout;

    #[test]
    fn cancellation_is_limited_to_discardable_requests() {
        for method in ["task.read", "attachment.export", "search.occurrences"] {
            assert!(cancel_on_drop(method));
        }
        for method in [
            "prompt.start",
            "queue.add",
            "request.resolve",
            "settings.update",
        ] {
            assert!(!cancel_on_drop(method));
        }
    }

    #[tokio::test]
    async fn attachment_burst_leaves_room_for_foreground_actions() {
        let admission = Admission::default();
        let preview = json!({"method":"attachment.export"});
        let mut reads = Vec::new();
        for _ in 0..=MAX_REQUESTS / 4 {
            tokio::select! {
                biased;
                read = admission.slot(&preview) => reads.push(read.unwrap()),
                _ = std::future::ready(()) => break,
            }
        }
        assert!(!reads.is_empty() && reads.len() <= MAX_REQUESTS / 4);
        let mut pending = std::pin::pin!(admission.slot(&preview));
        let prompt = json!({"method":"prompt.start"});
        tokio::select! {
            biased;
            _ = &mut pending => panic!("预览应排队"),
            result = admission.slot(&prompt) => {result.unwrap();}
        }
        reads.pop();
        timeout(Duration::from_secs(3), pending)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn waiting_log_readers_leave_capacity_for_task_actions() {
        let admission = Admission::default();
        let read = json!({"method":"command-output.read"});
        let mut readers = Vec::new();
        for _ in 0..16 {
            readers.push(admission.slot(&read).await.unwrap());
        }
        let mut next = std::pin::pin!(admission.slot(&read));
        let task = json!({"method":"task.read"});
        tokio::select! {
            biased;
            _ = &mut next => panic!("日志读取占用了前台名额"),
            result = admission.slot(&task) => { result.unwrap(); }
        }
        readers.pop();
        timeout(Duration::from_secs(3), next)
            .await
            .unwrap()
            .unwrap();
    }
}
