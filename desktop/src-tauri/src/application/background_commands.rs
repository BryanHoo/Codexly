use super::error::AppError;
use codexly_service::bing_wallpaper;
use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;
#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum DownloadWorkbenchBackgroundResponse {
    Cancelled,
    Saved { file_name: String },
}

#[tauri::command(rename_all = "camelCase")]
pub async fn download_workbench_background(
    app: AppHandle,
    day: String,
) -> Result<DownloadWorkbenchBackgroundResponse, AppError> {
    if !bing_wallpaper::is_valid_day(&day) {
        return Err(AppError::WorkbenchBackgroundUnavailable);
    }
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
    app.state::<super::daemon::Daemon>()
        .download(
            &format!("/v1/workbench-background/bing/image?day={day}"),
            &destination,
        )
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
