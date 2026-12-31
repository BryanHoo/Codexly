use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

use super::daemon::Daemon;
use super::error::AppError;
use codexly_service::temporary_workspace_settings::TemporaryWorkspaceSettings;

#[tauri::command]
pub async fn get_temporary_workspace_settings(
    app: AppHandle,
) -> Result<TemporaryWorkspaceSettings, AppError> {
    app.state::<Daemon>()
        .get("/v1/system/temporary-workspace")
        .await
}

#[tauri::command]
pub async fn choose_temporary_workspace_root(
    app: AppHandle,
) -> Result<Option<TemporaryWorkspaceSettings>, AppError> {
    let root = get_temporary_workspace_settings(app.clone())
        .await?
        .root_path;
    let (sender, receiver) = oneshot::channel();
    let mut dialog = app.dialog().file();
    if tokio::fs::metadata(&root)
        .await
        .is_ok_and(|metadata| metadata.is_dir())
    {
        dialog = dialog.set_directory(&root);
    }
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    // 使用异步原生目录选择器，取消时不修改配置，也不阻塞 WebView 或运行时线程。
    dialog.pick_folder(move |path| {
        let _ = sender.send(path);
    });
    let Some(selected) = receiver
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?
    else {
        return Ok(None);
    };
    let selected = selected
        .into_path()
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    app.state::<Daemon>()
        .json(
            "PUT",
            "/v1/system/temporary-workspace",
            TemporaryWorkspaceSettings {
                root_path: selected,
            },
        )
        .await
}
