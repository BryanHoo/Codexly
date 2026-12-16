use super::error::AppError;
use crate::infrastructure::{
    app_storage,
    bing_wallpaper::{self, BingWallpaper},
};
use serde::Serialize;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio::{fs, sync::oneshot};
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchBackgroundResponse {
    asset_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum DownloadWorkbenchBackgroundResponse {
    Cancelled,
    Saved { file_name: String },
}

#[tauri::command]
pub async fn list_workbench_backgrounds() -> Result<Vec<BingWallpaper>, AppError> {
    bing_wallpaper::list_wallpapers()
        .await
        .map_err(|_| AppError::WorkbenchBackgroundUnavailable)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_workbench_background(
    app: AppHandle,
    day: Option<String>,
    thumbnail: Option<bool>,
) -> Result<WorkbenchBackgroundResponse, AppError> {
    let asset = cached_wallpaper(&app, day.as_deref(), thumbnail.unwrap_or(false)).await?;
    app.asset_protocol_scope()
        .allow_file(&asset)
        .map_err(|_| AppError::WorkbenchBackgroundUnavailable)?;
    Ok(WorkbenchBackgroundResponse {
        asset_path: asset.to_string_lossy().into_owned(),
    })
}

async fn cached_wallpaper(
    app: &AppHandle,
    day: Option<&str>,
    thumbnail: bool,
) -> Result<PathBuf, AppError> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|_| AppError::WorkbenchBackgroundUnavailable)?;
    let pinned = pinned_day(app).await;
    bing_wallpaper::cached_wallpaper(&root, pinned.as_deref(), day, thumbnail)
        .await
        .map_err(|_| AppError::WorkbenchBackgroundUnavailable)
}

async fn pinned_day(app: &AppHandle) -> Option<String> {
    let root = crate::infrastructure::app_data::directory(app).ok()?;
    let preferences = app_storage::read_preferences(&root).await.ok()?;
    let value: serde_json::Value =
        serde_json::from_str(preferences.get("codeagent.workbench-background-preference")?).ok()?;
    value
        .get("selectedBingDay")?
        .as_str()
        .filter(|day| bing_wallpaper::is_valid_day(day))
        .map(str::to_owned)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn download_workbench_background(
    app: AppHandle,
    day: String,
) -> Result<DownloadWorkbenchBackgroundResponse, AppError> {
    let source = cached_wallpaper(&app, Some(&day), false).await?;
    let file_name = format!("Bing-{day}.jpg");
    let (sender, receiver) = oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .add_filter("JPEG", &["jpg"])
        .set_file_name(&file_name);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.save_file(move |path| {
        let _ = sender.send(path);
    });
    let Some(selected) = receiver
        .await
        .map_err(|_| AppError::WorkbenchBackgroundUnavailable)?
    else {
        return Ok(DownloadWorkbenchBackgroundResponse::Cancelled);
    };
    let mut destination = selected
        .into_path()
        .map_err(|_| AppError::WorkbenchBackgroundUnavailable)?;
    if destination.extension().is_none() {
        destination.set_extension("jpg");
    }
    // 目标路径只来自系统保存窗口，前端不能指定路径或任意远程 URL。
    fs::copy(source, &destination)
        .await
        .map_err(|_| AppError::WorkbenchBackgroundUnavailable)?;
    Ok(DownloadWorkbenchBackgroundResponse::Saved {
        file_name: destination
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(&file_name)
            .to_owned(),
    })
}
