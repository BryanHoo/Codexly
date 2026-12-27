use super::error::AppError;
use crate::infrastructure::{app_data, local_catalog::LocalCatalog};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use tauri::Manager;

pub(crate) async fn migrate_global_instructions(app: &tauri::AppHandle) -> Result<(), AppError> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let directory = app_data::directory(app).map_err(|_| AppError::FilesystemRequestFailed)?;
    Ok(codexly_service::local_catalog::migrate_global_instructions(&directory, &home).await?)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Read {},
    Patch { changes: Value },
}

async fn deliver(directory: &Path, input: Value) -> Result<Value, AppError> {
    let request: Request = serde_json::from_value(input)
        .map_err(|_| AppError::Acp("Invalid application preferences request".into()))?;
    let catalog = LocalCatalog::at(directory)?;
    match request {
        Request::Read {} => Ok(catalog.preferences().await?),
        Request::Patch { changes } => Ok(catalog.patch_preferences(changes).await?),
    }
}

/// 主窗口专用的纯本地偏好命令；目录由应用提供，不接收前端来源、路径或运行时参数。
#[tauri::command]
pub async fn application_preferences_request(
    app: tauri::AppHandle,
    request: Value,
) -> Result<Value, AppError> {
    // 写入委托给 Web 与桌面共用的 ACP 宿主，前端仅能回传确认版本和正文。
    let method = match request["type"].as_str() {
        Some("instructionsTargets") => Some(("application.instructions.targets", json!({}))),
        Some("saveInstructions") => {
            Some(("application.instructions.save", request["input"].clone()))
        }
        _ => None,
    };
    if let Some((method, params)) = method {
        return app
            .state::<super::state::AppState>()
            .acp
            .host
            .request(&app, method, None, params)
            .await;
    }
    let directory = app_data::directory(&app).map_err(|_| AppError::FilesystemRequestFailed)?;
    deliver(&directory, request).await
}

#[cfg(test)]
#[path = "application_preferences_commands_tests.rs"]
mod tests;
