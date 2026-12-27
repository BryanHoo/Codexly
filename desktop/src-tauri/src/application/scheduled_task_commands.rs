use super::error::AppError;
use serde_json::Value;

#[tauri::command(rename_all = "camelCase")]
pub async fn preview_scheduled_task(schedule: Value) -> Result<Value, AppError> {
    crate::infrastructure::scheduled_tasks::preview(schedule)
        .await
        .map_err(|_| AppError::ScheduledTaskInvalid)
}
