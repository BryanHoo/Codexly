use std::collections::BTreeMap;

use codexly_service::task_notification::TaskNotification as Notice;
use serde::Deserialize;
use tauri::{AppHandle, Manager};

use super::{notification_delivery, tray_commands::tray_task_route};

const LANGUAGE_STORAGE_KEY: &str = "codeagent.language-preference";
const NOTIFICATION_STORAGE_KEY: &str = "codeagent.notification-preference";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTaskTarget {
    project_id: String,
    task_id: String,
}

/// 已读只撤销系统提醒，不修改任务审批和待回答事实。
#[tauri::command(rename_all = "camelCase")]
pub fn dismiss_task_notifications(app: AppHandle, tasks: Vec<NotificationTaskTarget>) {
    // 共享历史最多 500 条；此边界同样限制一次请求的处理量。
    for task in tasks.into_iter().take(500) {
        if let Ok(route) = tray_task_route(&task.project_id, &task.task_id) {
            notification_delivery::clear(&app, Some(&route));
        }
    }
}

#[derive(Default)]
pub struct NotificationRuntime {
    pub(super) deliveries: notification_delivery::DeliveryRegistry,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum NotificationLanguage {
    En,
    ZhCn,
}

#[derive(Debug, Eq, PartialEq)]
pub(super) struct TaskNotification {
    pub(super) body: String,
    pub(super) route: String,
    pub(super) title: String,
    pub(super) identity: Option<String>,
}

#[derive(Deserialize)]
struct StoredNotificationPreference {
    enabled: bool,
    version: u8,
}

#[derive(Deserialize)]
struct StoredLanguagePreference {
    language: String,
    version: u8,
}

pub(super) async fn observe_task_notification(
    app: &AppHandle,
    notice: Notice,
    project_id: &str,
    task_id: &str,
    task_name: Option<&str>,
) {
    let Ok(route) = tray_task_route(project_id, task_id) else {
        return;
    };
    match notice {
        Notice::Dismiss => notification_delivery::clear(app, Some(&route)),
        // 关闭信号只撤销同一请求，较晚到达的旧请求终态不能移除新问题的提醒。
        Notice::Resolved { identity } => app
            .state::<NotificationRuntime>()
            .deliveries
            .resolve(&route, &identity),
        notice => {
            let preferences = read_preferences(app).await;
            if notifications_enabled(&preferences)
                && let Some(notification) = render(
                    notice,
                    route,
                    task_name.unwrap_or(task_id),
                    notification_language(&preferences),
                )
            {
                notification_delivery::send(app, notification);
            }
        }
    }
}

async fn read_preferences(app: &AppHandle) -> BTreeMap<String, String> {
    app.state::<super::daemon::Daemon>()
        .preferences()
        .await
        .unwrap_or_default()
}

fn notifications_enabled(preferences: &BTreeMap<String, String>) -> bool {
    preferences
        .get(NOTIFICATION_STORAGE_KEY)
        .and_then(|value| serde_json::from_str::<StoredNotificationPreference>(value).ok())
        .is_none_or(|preference| preference.version != 1 || preference.enabled)
}

fn notification_language(preferences: &BTreeMap<String, String>) -> NotificationLanguage {
    preferences
        .get(LANGUAGE_STORAGE_KEY)
        .and_then(|value| serde_json::from_str::<StoredLanguagePreference>(value).ok())
        .filter(|preference| preference.version == 1 && preference.language == "en")
        .map_or(NotificationLanguage::ZhCn, |_| NotificationLanguage::En)
}

fn render(
    notice: Notice,
    route: String,
    task_name: &str,
    language: NotificationLanguage,
) -> Option<TaskNotification> {
    use NotificationLanguage::*;
    let body = match (&notice, language) {
        (Notice::Dismiss | Notice::Resolved { .. }, _) => return None,
        (Notice::Completed, ZhCn) => "Task 已完成".to_owned(),
        (Notice::Completed, En) => "Task completed".to_owned(),
        (Notice::Interrupted, ZhCn) => "Task 已中断，无法继续".to_owned(),
        (Notice::Interrupted, En) => "Task was interrupted and cannot continue".to_owned(),
        (Notice::Failed, ZhCn) => "Task 运行失败".to_owned(),
        (Notice::Failed, En) => "Task failed".to_owned(),
        (Notice::FailedWithMessage { message }, ZhCn) => format!("Task 运行失败：{message}"),
        (Notice::FailedWithMessage { message }, En) => format!("Task failed: {message}"),
        (Notice::WaitingInput { .. }, ZhCn) => "Task 等待输入".to_owned(),
        (Notice::WaitingInput { .. }, En) => "Task is waiting for input".to_owned(),
        (Notice::WaitingApproval { .. }, ZhCn) => "Task 等待审批".to_owned(),
        (Notice::WaitingApproval { .. }, En) => "Task is waiting for approval".to_owned(),
        (Notice::WaitingAsyncAnswer { .. }, ZhCn) => "Task 有待回答的问题，请处理".to_owned(),
        (Notice::WaitingAsyncAnswer { .. }, En) => {
            "Task has questions awaiting your answer".to_owned()
        }
    };
    let name = task_name.trim();
    let name = if name.is_empty() { "Task" } else { name };
    Some(TaskNotification {
        identity: match notice {
            Notice::WaitingApproval { identity }
            | Notice::WaitingInput { identity }
            | Notice::WaitingAsyncAnswer { identity } => Some(identity),
            _ => None,
        },
        body,
        route,
        title: format!("Codexly · {name}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_notifications_render_the_backend_decision() {
        let route = tray_task_route("project-1", "task-1").unwrap();
        assert_eq!(
            render(
                Notice::Completed,
                route.clone(),
                "  修复底层通知 ",
                NotificationLanguage::ZhCn
            ),
            Some(TaskNotification {
                identity: None,
                body: "Task 已完成".to_owned(),
                route: "p/project-1/t/task-1".to_owned(),
                title: "Codexly · 修复底层通知".to_owned(),
            })
        );
        let notice = render(
            Notice::WaitingInput {
                identity: "r1".into(),
            },
            route,
            "Task",
            NotificationLanguage::En,
        )
        .unwrap();
        assert_eq!(notice.body, "Task is waiting for input");
        assert_eq!(notice.identity.as_deref(), Some("r1"));
    }
}
