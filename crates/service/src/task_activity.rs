use std::collections::{HashMap, HashSet};

pub use codexly_shared::task_activity::{TaskActivitySnapshot, TaskActivityStatus};

use serde_json::Value;

const MAX_TASK_METADATA: usize = 2_048;
#[path = "task_activity_async_questions.rs"]
pub mod async_questions;
#[path = "task_activity_terminal_events.rs"]
mod terminal_events;
use terminal_events::Terminal;

#[derive(Clone, Debug)]
struct TaskActivityRecord {
    async_questions: async_questions::AsyncQuestions,
    approval_request_ids: HashSet<String>,
    pending_request_ids: HashSet<String>,
    snapshot: TaskActivitySnapshot,
    terminal: Option<Terminal>,
}

impl TaskActivityRecord {
    fn clear_pending_requests(&mut self) {
        self.async_questions = async_questions::AsyncQuestions::default();
        self.approval_request_ids.clear();
        self.pending_request_ids.clear();
        self.snapshot.requires_approval = false;
    }

    fn active_status(&self) -> TaskActivityStatus {
        if self.async_questions.is_pending() || !self.pending_request_ids.is_empty() {
            TaskActivityStatus::Waiting
        } else {
            TaskActivityStatus::Running
        }
    }

    fn refresh_approval_state(&mut self) {
        self.snapshot.requires_approval = !self.approval_request_ids.is_empty();
    }
}

#[derive(Debug, Default)]
pub(crate) struct TaskActivityState {
    activities: Vec<TaskActivityRecord>,
    titles: HashMap<String, String>,
}

impl TaskActivityState {
    fn apply_event(&mut self, project_id: &str, event: &Value) -> bool {
        let Some(task_id) = event["taskId"].as_str() else {
            return false;
        };
        match event["type"].as_str() {
            Some("item.completed") => self.apply_async_question_event(project_id, task_id, event),
            Some("task.metadata_changed") => {
                let title = event_text(event, "/payload/title");
                self.update_title(project_id, task_id, title)
            }
            Some("task.removed") => self.remove_task(project_id, task_id),
            Some("turn.started") => {
                let started_at = event_text(event, "/payload/turn/startedAt")
                    .or_else(|| event_text(event, "/timestamp"))
                    .map(str::to_owned);
                let inserted = self.activity_index(project_id, task_id).is_none();
                let record = self.ensure_activity(project_id, task_id);
                let changed = inserted
                    || record.snapshot.status != TaskActivityStatus::Running
                    || !record.pending_request_ids.is_empty()
                    || record.snapshot.started_at != started_at;
                record.snapshot.status = TaskActivityStatus::Running;
                record.terminal = None;
                record.snapshot.started_at = started_at;
                record.clear_pending_requests();
                record.async_questions.begin_turn(event["turnId"].as_str());
                changed
            }
            Some("pending_request.created") => {
                let request_id = event_text(event, "/payload/request/requestId").map(str::to_owned);
                let requires_approval = event_text(event, "/payload/request/type")
                    .is_some_and(is_approval_request_type);
                let record = self.ensure_activity(project_id, task_id);
                let mut changed = record.snapshot.status != TaskActivityStatus::Waiting;
                record.snapshot.status = TaskActivityStatus::Waiting;
                record.terminal = None;
                if let Some(request_id) = request_id {
                    changed |= record.pending_request_ids.insert(request_id.clone());
                    if requires_approval {
                        changed |= record.approval_request_ids.insert(request_id);
                    }
                }
                record.refresh_approval_state();
                changed
            }
            Some("pending_request.resolved" | "pending_request.expired") => {
                let request_id = event_text(event, "/payload/request/requestId");
                let Some(index) = self.activity_index(project_id, task_id) else {
                    return false;
                };
                let record = &mut self.activities[index];
                let mut removed =
                    request_id.is_some_and(|id| record.pending_request_ids.remove(id));
                removed |= request_id.is_some_and(|id| record.approval_request_ids.remove(id));
                record.refresh_approval_state();
                if record.pending_request_ids.is_empty()
                    && !record.async_questions.is_pending()
                    && record.snapshot.status == TaskActivityStatus::Waiting
                {
                    record.snapshot.status = TaskActivityStatus::Running;
                    return true;
                }
                removed
            }
            Some("turn.completed") => {
                if event_text(event, "/payload/turn/stopReason") == Some("cancelled") {
                    let Some(index) = self.activity_index(project_id, task_id) else {
                        return false;
                    };
                    self.activities.remove(index);
                    return true;
                }
                let failed = event_text(event, "/payload/turn/status")
                    .is_some_and(|status| matches!(status, "failed" | "interrupted"));
                self.set_terminal_status(project_id, task_id, failed)
            }
            Some("provider.error") if event["payload"]["willRetry"].as_bool() == Some(false) => {
                self.set_terminal_status(project_id, task_id, true)
            }
            Some("task.status_updated") => match event_text(event, "/payload/status") {
                Some("running") => {
                    let started_at = event_text(event, "/timestamp").map(str::to_owned);
                    let inserted = self.activity_index(project_id, task_id).is_none();
                    let record = self.ensure_activity(project_id, task_id);
                    let was_active = matches!(
                        record.snapshot.status,
                        TaskActivityStatus::Running | TaskActivityStatus::Waiting
                    );
                    let status = record.active_status();
                    let mut changed = inserted || record.snapshot.status != status;
                    record.snapshot.status = status;
                    record.terminal = None;
                    if (inserted || !was_active || record.snapshot.started_at.is_none())
                        && started_at.is_some()
                    {
                        changed |= record.snapshot.started_at != started_at;
                        record.snapshot.started_at = started_at;
                    }
                    changed
                }
                Some("failed") => self.set_terminal_status(project_id, task_id, true),
                Some("idle") => {
                    // 权威空闲可以补齐遗漏的回合终态；已有失败提醒不能降级为完成。
                    let active = self
                        .activity_index(project_id, task_id)
                        .is_some_and(|index| {
                            matches!(
                                self.activities[index].snapshot.status,
                                TaskActivityStatus::Running | TaskActivityStatus::Waiting
                            )
                        });
                    active && self.set_terminal_status(project_id, task_id, false)
                }
                _ => false,
            },
            _ => false,
        }
    }

    // 每个事件流只服务一个项目，标题缓存供尚未打开详情的后台任务和托盘复用。
    fn update_title(&mut self, project_id: &str, task_id: &str, title: Option<&str>) -> bool {
        let Some(name) = title.map(str::trim).filter(|name| !name.is_empty()) else {
            return false;
        };
        if self.task_name(task_id) == Some(name) {
            return false;
        }
        if !self.titles.contains_key(task_id) && self.titles.len() >= MAX_TASK_METADATA {
            self.evict_inactive_metadata();
        }
        self.titles.insert(task_id.to_owned(), name.to_owned());
        if let Some(index) = self.activity_index(project_id, task_id) {
            self.activities[index].snapshot.task_name = name.to_owned();
            return true;
        }
        false
    }

    pub fn remember_task_snapshot(
        &mut self,
        project_id: &str,
        snapshot: &Value,
        sequence: u64,
    ) -> bool {
        let (Some(task_id), Some(title), Some(status)) = (
            snapshot["id"].as_str(),
            snapshot["title"].as_str(),
            snapshot["status"].as_str(),
        ) else {
            return false;
        };
        let previous = self
            .activity_index(project_id, task_id)
            .map(|index| self.activities[index].snapshot.clone());
        self.update_title(project_id, task_id, Some(title));
        let requests = snapshot["pendingRequests"].as_array();
        if status == "running" || requests.is_some_and(|list| !list.is_empty()) {
            let record = self.ensure_activity(project_id, task_id);
            record.pending_request_ids.clear();
            record.approval_request_ids.clear();
            for request in requests.into_iter().flatten() {
                let Some(id) = request["requestId"].as_str() else {
                    continue;
                };
                record.pending_request_ids.insert(id.to_owned());
                if request["type"]
                    .as_str()
                    .is_some_and(is_approval_request_type)
                {
                    record.approval_request_ids.insert(id.to_owned());
                }
            }
            record.refresh_approval_state();
            if let Some(turn) = snapshot["turns"]
                .as_array()
                .and_then(|turns| turns.iter().rev().find(|turn| turn["status"] == "running"))
            {
                record.async_questions.restore(turn);
                if let Some(started) = turn["startedAt"].as_str() {
                    record.snapshot.started_at = Some(started.to_owned());
                }
            }
            record.terminal = None;
            record.snapshot.status = record.active_status();
        } else if let Some(index) = self.activity_index(project_id, task_id) {
            let record = &mut self.activities[index];
            // 详情只收敛活跃任务，避免历史失败重新生成提醒或被空闲快照降级。
            if matches!(
                record.snapshot.status,
                TaskActivityStatus::Running | TaskActivityStatus::Waiting
            ) {
                record.snapshot.status = if status == "failed" {
                    TaskActivityStatus::Failed
                } else {
                    TaskActivityStatus::Completed
                };
                record.terminal = Some(Terminal::new(sequence));
                record.clear_pending_requests();
            }
        }
        // 只在可见摘要变化时唤醒订阅者，否则任意一端重读详情都会触发全局刷新。
        self.activity_index(project_id, task_id)
            .map(|index| &self.activities[index].snapshot)
            != previous.as_ref()
    }

    pub fn snapshot(&self, latest: u64) -> impl Iterator<Item = (&TaskActivitySnapshot, u64, u64)> {
        self.activities.iter().map(move |record| {
            let (sequence, version) = record
                .terminal
                .map_or((latest, latest.max(1)), |t| (t.sequence, t.version));
            (&record.snapshot, sequence, version)
        })
    }

    pub fn task_name(&self, task_id: &str) -> Option<&str> {
        self.titles.get(task_id).map(String::as_str)
    }

    fn activity_index(&self, project_id: &str, task_id: &str) -> Option<usize> {
        self.activities.iter().position(|record| {
            record.snapshot.project_id == project_id && record.snapshot.task_id == task_id
        })
    }

    fn ensure_activity(&mut self, project_id: &str, task_id: &str) -> &mut TaskActivityRecord {
        if let Some(index) = self.activity_index(project_id, task_id) {
            return &mut self.activities[index];
        }
        // 运行与未查看终态是权威状态，不能按缓存容量淘汰；查看、归档和删除负责释放。
        self.activities.push(TaskActivityRecord {
            async_questions: async_questions::AsyncQuestions::default(),
            approval_request_ids: HashSet::new(),
            pending_request_ids: HashSet::new(),
            terminal: None,
            snapshot: TaskActivitySnapshot {
                project_id: project_id.to_owned(),
                requires_approval: false,
                root_path: None,
                started_at: None,
                status: TaskActivityStatus::Running,
                task_id: task_id.to_owned(),
                task_name: self.task_name(task_id).unwrap_or(task_id).to_owned(),
            },
        });
        self.activities
            .last_mut()
            .expect("activity was just inserted")
    }

    fn evict_inactive_metadata(&mut self) {
        let active_ids = self
            .activities
            .iter()
            .map(|record| record.snapshot.task_id.as_str())
            .collect::<HashSet<_>>();
        let candidate = self
            .titles
            .keys()
            .find(|task_id| !active_ids.contains(task_id.as_str()))
            .cloned();
        if let Some(task_id) = candidate {
            self.titles.remove(&task_id);
        }
    }

    fn remove_task(&mut self, project_id: &str, task_id: &str) -> bool {
        self.titles.remove(task_id);
        let original_len = self.activities.len();
        self.activities.retain(|record| {
            record.snapshot.project_id != project_id || record.snapshot.task_id != task_id
        });
        self.activities.len() != original_len
    }

    fn set_terminal_status(&mut self, project_id: &str, task_id: &str, failed: bool) -> bool {
        let status = if failed {
            TaskActivityStatus::Failed
        } else {
            TaskActivityStatus::Completed
        };
        let record = self.ensure_activity(project_id, task_id);
        let changed = record.snapshot.status != status || !record.pending_request_ids.is_empty();
        record.snapshot.status = status;
        record.clear_pending_requests();
        changed
    }
}

fn is_approval_request_type(request_type: &str) -> bool {
    matches!(
        request_type,
        "command_approval"
            | "tool_approval"
            | "terminal_input_approval"
            | "file_change_approval"
            | "permissions_approval"
            | "mcp_elicitation"
            | "plugin_install_suggestion"
    )
}

fn event_text<'a>(event: &'a Value, pointer: &str) -> Option<&'a str> {
    event.pointer(pointer).and_then(Value::as_str)
}
