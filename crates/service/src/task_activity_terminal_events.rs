use super::{TaskActivityState, TaskActivityStatus, event_text};
use serde_json::Value;

impl TaskActivityState {
    pub fn acknowledge_at(
        &mut self,
        project_id: &str,
        task_id: &str,
        version: u64,
        latest: u64,
    ) -> bool {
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
            .snapshot
            .terminal_sequence
            .unwrap_or(latest)
            .max(1)
            != version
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
            let snapshot = &mut self.activities[index].snapshot;
            let previous = snapshot.terminal_sequence.replace(sequence);
            return changed || previous != Some(sequence);
        }
        changed
    }
}
