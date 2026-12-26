use super::error::AppError;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

fn valid_export(file_name: &str) -> bool {
    // 建议名不能穿越目录，实际路径只来自用户确认的原生保存窗口。
    !file_name.is_empty()
        && file_name.len() <= 255
        && file_name.ends_with(".json")
        && !file_name
            .chars()
            .any(|c| c.is_control() || "/\\:*?\"<>|".contains(c))
}

#[tauri::command]
pub async fn save_conversation_export(
    app: AppHandle,
    file_name: String,
    project_id: String,
    task_id: String,
) -> Result<Option<String>, AppError> {
    if !valid_export(&file_name) {
        return Err(AppError::FilesystemRequestFailed);
    }
    let (sender, receiver) = oneshot::channel();
    app.dialog()
        .file()
        .add_filter("JSON", &["json"])
        .set_file_name(&file_name)
        .save_file(move |path| {
            let _ = sender.send(path);
        });
    // 使用非阻塞 Dialog 回调，取消是正常结果；文件 IO 交给 Tokio，避免阻塞 WebView/UI 线程。
    let Some(selected) = receiver
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?
    else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    codexly_service::conversation_export::export(
        &project_id,
        &task_id,
        Some(path.clone()),
        |cursor| {
            // 每页经与工作台相同的任务归属和临时目录校验，不允许前端传入任意宿主路径。
            let response = super::acp_task_commands::acp_task_request(
                app.clone(),
                project_id.clone(),
                "task.read".into(),
                serde_json::json!({"taskId":task_id,"cursor":cursor,"summary":false}),
                None,
            );
            async move {
                let mut result = response
                    .await
                    .map_err(|_| std::io::Error::other("Cannot read history"))?;
                Ok(result["snapshot"].take())
            }
        },
    )
    .await
    .map_err(|_| AppError::FilesystemRequestFailed)?;
    Ok(Some(
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(&file_name)
            .to_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_unicode_json_and_rejects_paths() {
        assert!(valid_export("对话.json"));
        for name in [
            "../record.json",
            "C:\\record.json",
            "nested/record.json",
            "file.txt",
            "bad\n.json",
        ] {
            assert!(!valid_export(name));
        }
    }
}
