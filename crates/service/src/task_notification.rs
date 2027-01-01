//! 同一项目只在事件首次入库时判定提醒，重放和不同终端共享判定结果。
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::VecDeque,
    hash::{DefaultHasher, Hash, Hasher},
};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TaskNotification {
    Dismiss,
    Resolved { identity: String },
    WaitingApproval { identity: String },
    WaitingInput { identity: String },
    WaitingAsyncAnswer { identity: String },
    Completed,
    Interrupted,
    Failed,
    FailedWithMessage { message: String },
}

#[derive(Default)]
pub(crate) struct Notifications {
    recent: VecDeque<u64>,
}

impl Notifications {
    // 仅存近期提醒的指纹，不随回合数量或外部 ID 长度无界增长。去重不参与执行或权限判定。
    fn first(&mut self, key: impl Hash) -> bool {
        let mut hash = DefaultHasher::new();
        key.hash(&mut hash);
        let fingerprint = hash.finish();
        if self.recent.contains(&fingerprint) {
            return false;
        }
        if self.recent.len() == 256 {
            self.recent.pop_front();
        }
        self.recent.push_back(fingerprint);
        true
    }

    pub(crate) fn classify(&mut self, event: &Value) -> Option<TaskNotification> {
        use TaskNotification::*;
        let task = event["taskId"].as_str()?;
        let payload = &event["payload"];
        let request = &payload["request"];
        let terminal = match event["type"].as_str()? {
            "task.removed" | "turn.started" => return Some(Dismiss),
            "pending_request.resolved" | "pending_request.expired" => {
                return Some(Resolved {
                    identity: request["requestId"].as_str()?.to_owned(),
                });
            }
            "pending_request.created" => {
                let identity = request["requestId"].as_str()?.to_owned();
                return Some(if request["type"] == "user_input" {
                    WaitingInput { identity }
                } else {
                    WaitingApproval { identity }
                });
            }
            "item.completed" if crate::task_activity::async_questions::is_question(event) => {
                let item = payload["item"]["id"].as_str()?;
                return self
                    .first((task, event["turnId"].as_str()?, Some(item)))
                    .then(|| WaitingAsyncAnswer {
                        identity: item.to_owned(),
                    });
            }
            "provider.error" if payload["willRetry"] == false => FailedWithMessage {
                message: payload["message"].as_str()?.chars().take(2048).collect(),
            },
            "turn.completed" if payload["turn"]["stopReason"] != "cancelled" => {
                match payload["turn"]["status"].as_str()? {
                    "completed" => Completed,
                    "failed" => Failed,
                    "interrupted" => Interrupted,
                    _ => return None,
                }
            }
            _ => return None,
        };
        // 不可恢复错误和随后的结束事件共享一个终态。用户取消、自动重试均不占用去重名额。
        self.first((task, event["turnId"].as_str()?, None::<&str>))
            .then_some(terminal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn async_questions_only_notify_once_per_task_and_turn() {
        let mut state = Notifications::default();
        let mut event = json!({
            "type": "item.completed", "taskId": "task-1", "turnId": "turn-1",
            "payload": { "item": { "id": "q-1", "type": "message", "role": "assistant", "questions": [{ "title": "运行方式", "options": [] }] } }
        });
        let notice = TaskNotification::WaitingAsyncAnswer {
            identity: "q-1".into(),
        };
        assert_eq!(state.classify(&event), Some(notice.clone()));
        assert_eq!(state.classify(&event), None);
        event["taskId"] = json!("task-2");
        assert_eq!(state.classify(&event), Some(notice));
    }

    #[test]
    fn terminal_notification_is_unique_and_ignores_retry_and_user_cancellation() {
        let mut state = Notifications::default();
        let mut failure = json!({"type":"provider.error","payload":{"message":"连接失败","willRetry":true},"taskId":"t","turnId":"r"});
        let mut completed = json!({"type":"turn.completed","payload":{"turn":{"status":"interrupted","stopReason":"cancelled"}},"taskId":"t","turnId":"r"});
        assert_eq!(state.classify(&failure), None);
        assert_eq!(state.classify(&completed), None);
        failure["payload"]["willRetry"] = json!(false);
        assert_eq!(
            state.classify(&failure),
            Some(TaskNotification::FailedWithMessage {
                message: "连接失败".into()
            })
        );
        assert_eq!(state.classify(&failure), None);
        completed["payload"]["turn"] = json!({"status":"failed"});
        assert_eq!(state.classify(&completed), None);
        completed["turnId"] = json!("r2");
        assert_eq!(state.classify(&completed), Some(TaskNotification::Failed));
    }
}
