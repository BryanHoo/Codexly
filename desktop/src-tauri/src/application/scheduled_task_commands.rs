use serde::Serialize;

use crate::domain::scheduled_task::ScheduledTaskSchedule;
use crate::infrastructure::scheduled_tasks::resolve_schedule_runs;

use super::error::AppError;

#[derive(Serialize)]
pub struct ScheduledTaskPreview {
    dates: Vec<i64>,
}

#[tauri::command(rename_all = "camelCase")]
pub async fn preview_scheduled_task(
    schedule: ScheduledTaskSchedule,
) -> Result<ScheduledTaskPreview, AppError> {
    // 预览不获取调度器状态锁、不访问磁盘或 Provider；CPU 计算移出异步执行器。
    tauri::async_runtime::spawn_blocking(move || {
        resolve_schedule_runs(&schedule, jiff::Timestamp::now().as_millisecond(), 5)
            .map(|dates| ScheduledTaskPreview { dates })
            .map_err(|_| AppError::ScheduledTaskInvalid)
    })
    .await
    .map_err(|_| AppError::ScheduledTaskInvalid)?
}
