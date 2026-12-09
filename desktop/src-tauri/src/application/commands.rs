use serde_json::{Value, json};
use tauri::{AppHandle, State, ipc::Channel};

use super::state::performance_metrics::RuntimePerformanceMetricsSnapshot;
use super::{
    app_update::AppUpdateInstallProgress,
    app_update_runtime::{self, AutomaticUpdate},
};
use super::{error::AppError, state::AppState};
use crate::domain::runtime::RuntimeSnapshot;

#[tauri::command(rename_all = "camelCase")]
pub async fn connect_runtime(
    on_event: Channel,
    state: State<'_, AppState>,
) -> Result<RuntimeSnapshot, AppError> {
    Ok(state.connect(on_event).await)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn acknowledge_runtime_events(
    stream_id: u64,
    delivery_ids: Vec<u64>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state
        .acknowledge_runtime_events(stream_id, &delivery_ids)
        .await;
    Ok(())
}

#[tauri::command]
pub async fn get_app_info(app: AppHandle, refresh: Option<bool>) -> Result<Value, AppError> {
    if refresh == Some(true) {
        app_update_runtime::check(&app, true).await;
    }
    Ok(app_update_runtime::snapshot(&app).await)
}

#[tauri::command]
pub async fn set_automatic_app_update(
    app: AppHandle,
    mode: AutomaticUpdate,
) -> Result<(), AppError> {
    app_update_runtime::set_mode(&app, mode).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn install_app_update(
    app: AppHandle,
    version: String,
    on_progress: Channel<AppUpdateInstallProgress>,
) -> Result<(), AppError> {
    app_update_runtime::install(&app, &version, on_progress).await
}

#[tauri::command]
pub async fn get_runtime_performance_metrics(
    state: State<'_, AppState>,
) -> Result<RuntimePerformanceMetricsSnapshot, AppError> {
    Ok(state.runtime_performance_metrics().await)
}

#[tauri::command(rename_all = "camelCase")]
pub fn cancel_native_request(request_id: String, state: State<'_, AppState>) -> Value {
    json!({ "cancelled": state.cancel_request(&request_id) })
}

#[cfg(test)]
mod tests {
    #[test]
    fn scheduled_preview_should_be_registered_and_allowed() {
        assert!(include_str!("../../build.rs").contains("\"preview_scheduled_task\""));
        assert!(include_str!("../lib.rs").contains("preview_scheduled_task,"));
        assert!(
            include_str!("../../permissions/window-command-sets.toml")
                .contains("\"allow-preview-scheduled-task\"")
        );
    }
    #[test]
    fn runtime_ack_should_be_registered() {
        assert!(include_str!("../../build.rs").contains("\"acknowledge_runtime_events\""));
        assert!(include_str!("../lib.rs").contains("acknowledge_runtime_events,"));
    }

    #[test]
    fn task_board_command_should_be_registered_and_allowed() {
        let build_manifest = include_str!("../../build.rs");
        let permissions = include_str!("../../permissions/window-command-sets.toml");

        assert!(
            build_manifest.contains("\"list_completed_tasks\""),
            "Tauri app manifest must register list_completed_tasks"
        );
        assert!(
            permissions.contains("\"allow-list-completed-tasks\""),
            "main-window-commands must allow list_completed_tasks"
        );
    }
}
