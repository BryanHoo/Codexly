use super::error::AppError;
use tauri::{AppHandle, Manager};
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
    let target = export_path(&project_id, &task_id)?;
    app.state::<super::daemon::Daemon>()
        .download(&target, &path)
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    Ok(Some(
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(&file_name)
            .to_owned(),
    ))
}

fn export_path(project: &str, task: &str) -> Result<String, AppError> {
    if [project, task]
        .iter()
        .any(|v| matches!(*v, "" | "." | ".."))
    {
        return Err(AppError::FilesystemRequestFailed);
    }
    let mut uri =
        tauri::Url::parse("http://localhost/v1").map_err(|_| AppError::FilesystemRequestFailed)?;
    {
        let mut parts = uri
            .path_segments_mut()
            .map_err(|_| AppError::FilesystemRequestFailed)?;
        if project == "temporary" {
            parts.push(project);
        } else {
            parts.extend(["projects", project]);
        }
        parts.extend(["tasks", task]);
    }
    Ok(format!("{}?export=conversation", uri.path()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn export_uses_task_scoped_paths() {
        assert_eq!(
            export_path("temporary", "t").unwrap(),
            "/v1/temporary/tasks/t?export=conversation"
        );
        assert_eq!(
            export_path("p", "t/x").unwrap(),
            "/v1/projects/p/tasks/t%2Fx?export=conversation"
        );
        assert!(export_path("..", "t").is_err());
    }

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
