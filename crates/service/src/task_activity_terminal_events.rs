use super::{TaskActivityState, TaskActivityStatus, event_text};
use serde_json::Value;
use std::sync::{
    LazyLock,
    atomic::{AtomicU64, Ordering},
};

#[derive(Clone, Copy, Debug)]
pub(super) struct Terminal {
    pub sequence: u64,
    pub version: u64,
}

impl Terminal {
    pub fn new(sequence: u64) -> Self {
        // 事件序号会在重启后从头计数，纯快照恢复也可能没有新事件。已读凭证单独分配，
        // 进程启动时随机化起点并预留 52 位递增空间，保证旧客户端仍可用 JS 安全整数原样回传。
        static NEXT: LazyLock<AtomicU64> = LazyLock::new(|| {
            AtomicU64::new((uuid::Uuid::new_v4().as_u128() as u64) & ((1 << 52) - 1))
        });
        Self {
            sequence,
            version: NEXT.fetch_add(1, Ordering::Relaxed) + 1,
        }
    }
}

impl TaskActivityState {
    pub fn acknowledge_at(&mut self, project_id: &str, task_id: &str, version: u64) -> bool {
        let Some(index) = self.activity_index(project_id, task_id) else {
            return false;
        };
        if matches!(
            self.activities[index].snapshot.status,
            TaskActivityStatus::Running | TaskActivityStatus::Waiting
        ) {
            return false;
        }
        // 切换任务时发出的确认可能迟到，不能消费随后结束的新回合。
        if self.activities[index]
            .terminal
            .is_none_or(|current| current.version != version)
        {
            return false;
        }
        self.activities.remove(index);
        true
    }

    pub fn record(&mut self, project_id: &str, event: &Value, sequence: u64) -> bool {
        let changed = self.apply_event(project_id, event);
        let terminal_event = match event["type"].as_str() {
            Some("turn.completed") => true,
            Some("provider.error") => changed,
            Some("task.status_updated") => {
                changed
                    && matches!(
                        event_text(event, "/payload/status"),
                        Some("idle" | "failed")
                    )
            }
            _ => false,
        };
        if !terminal_event {
            return changed;
        }
        let Some(task_id) = event["taskId"].as_str() else {
            return changed;
        };
        // 摘要引用终态事件的序号，项目中其他任务的新事件不会改变已读身份。
        if let Some(index) = self.activity_index(project_id, task_id) {
            self.activities[index].terminal = Some(Terminal::new(sequence));
            return true;
        }
        changed
    }
}
