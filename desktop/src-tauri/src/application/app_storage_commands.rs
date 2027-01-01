use std::collections::BTreeMap;

use super::daemon::Daemon;
use tauri::{AppHandle, Manager, State};

use super::{app_storage_runtime::AppStorageRuntime, error::AppError};
use crate::infrastructure::app_storage;

#[tauri::command(rename_all = "camelCase")]
pub async fn initialize_app_storage(
    app: AppHandle,
) -> Result<Option<BTreeMap<String, String>>, AppError> {
    // 仅从后台加载已提交的偏好。缺失时不能创建空文件，否则首次迁移会被误判为已完成。
    let stored: Option<BTreeMap<String, String>> =
        app.state::<Daemon>().get("/v1/system/preferences").await?;
    let Some(preferences) = stored else {
        return Ok(None);
    };
    super::product_name::apply(
        &app,
        preferences
            .get(super::product_name::KEY)
            .map(String::as_str),
        true,
    )
    .await;
    Ok(Some(preferences))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn update_app_preferences(
    app: AppHandle,
    runtime: State<'_, AppStorageRuntime>,
    updates: BTreeMap<String, Option<String>>,
) -> Result<(), AppError> {
    app_storage::validate_preference_updates(&updates)
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let notifications_enabled = updates
        .get("codeagent.notification-preference")
        .and_then(Option::as_deref)
        .and_then(|value| serde_json::from_str::<serde_json::Value>(value).ok())
        .filter(|value| value["version"] == 1)
        .and_then(|value| value["enabled"].as_bool());
    let product_name = updates.get(super::product_name::KEY).cloned();
    let presentation = app.state::<super::product_name::ProductName>();
    // 只串行名称偏好，确保原生菜单和写入队列按同一顺序接收更改。
    let _product_name_update = if product_name.is_some() {
        Some(presentation.update.lock().await)
    } else {
        None
    };
    runtime
        .enqueue(app.state::<Daemon>().inner().clone(), updates)
        .await?;
    if let Some(name) = product_name {
        super::product_name::apply(&app, name.as_deref(), false).await;
    }
    if let Some(enabled) = notifications_enabled {
        // 与通知登记使用同一锁；偏好落盘前也拒绝迟到的旧事件，重新开启可立即接收新通知。
        app.state::<super::notification_commands::NotificationRuntime>()
            .deliveries
            .set_enabled(enabled);
    }
    Ok(())
}
