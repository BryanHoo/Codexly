use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskActivityStatus {
    Completed,
    Failed,
    Running,
    Waiting,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskActivitySnapshot {
    pub project_id: String,
    pub requires_approval: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub status: TaskActivityStatus,
    pub task_id: String,
    pub task_name: String,
    #[serde(skip)]
    pub terminal_sequence: Option<u64>,
}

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
