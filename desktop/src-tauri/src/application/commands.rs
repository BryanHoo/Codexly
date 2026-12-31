use super::error::AppError;
use super::{
    app_update::AppUpdateInstallProgress,
    app_update_runtime::{self, AutomaticUpdate},
};
use serde_json::Value;
use tauri::{AppHandle, ipc::Channel};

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
