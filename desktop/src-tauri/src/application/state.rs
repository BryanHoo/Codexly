use super::{
    request_cancellation::RequestCancellationRegistry,
    task_activity::{TaskActivitySnapshot, TaskActivityStatus},
};
use serde::Deserialize;
use tokio::sync::RwLock;

#[derive(Deserialize)]
pub(super) struct TrayActivity {
    #[serde(flatten)]
    value: TaskActivitySnapshot,
    version: u64,
}

#[derive(Default)]
pub struct AppState {
    pub terminals: crate::infrastructure::terminal::TerminalManager,
    pub(crate) requests: RequestCancellationRegistry,
    pub(super) subscriptions: super::daemon_transport::Subscriptions,
    activities: RwLock<Vec<TrayActivity>>,
}

impl AppState {
    pub(super) async fn replace_activities(
        &self,
        activities: Vec<TrayActivity>,
    ) -> Vec<TaskActivitySnapshot> {
        *self.activities.write().await = activities;
        self.task_activity_snapshot().await
    }
    pub(super) async fn task_activity_snapshot(&self) -> Vec<TaskActivitySnapshot> {
        self.activities
            .read()
            .await
            .iter()
            .map(|item| item.value.clone())
            .collect()
    }
    pub(super) async fn terminal_version(&self, project: &str, task: &str) -> Option<u64> {
        self.activities
            .read()
            .await
            .iter()
            .find(|item| {
                item.value.project_id == project
                    && item.value.task_id == task
                    && matches!(
                        item.value.status,
                        TaskActivityStatus::Completed | TaskActivityStatus::Failed
                    )
            })
            .map(|item| item.version)
    }
}
