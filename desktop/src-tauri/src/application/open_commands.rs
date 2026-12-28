use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, State};

use super::{error::AppError, state::AppState, task_workspace};
use crate::infrastructure::workspace;

fn external_url(input: &str) -> Option<tauri::Url> {
    // 窗口权限只决定谁能调用。原生边界仍须限制协议，禁止把文件路径或自定义协议交给系统。
    let url = tauri::Url::parse(input).ok()?;
    matches!(url.scheme(), "http" | "https").then_some(url)
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), &'static str> {
    let url = external_url(&url).ok_or("Invalid external URL")?;
    // 沿用原插件的系统默认浏览器调用，不允许前端指定程序或额外参数。
    tauri::async_runtime::spawn_blocking(move || open::that_detached(url.as_str()))
        .await
        .map_err(|_| "Failed to start URL opener")?
        .map_err(|_| "Failed to open external URL")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenProjectInput {
    app_id: String,
    fallback_to_existing_ancestor: Option<bool>,
    path: Option<String>,
    task_id: Option<String>,
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_project_open_capabilities() -> Result<Value, AppError> {
    let (platform, apps) = workspace::platform_apps().await;
    Ok(json!({"apps": apps, "platform": platform}))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn open_project(
    app: AppHandle,
    project_id: String,
    root_path: Option<String>,
    input: OpenProjectInput,
    _state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let OpenProjectInput {
        app_id,
        fallback_to_existing_ancestor,
        path,
        task_id,
    } = input;
    // 绝对路径不依赖项目；相对路径由当前目录或任务 cwd 定位。
    let root = task_workspace::resolve_preview_root(
        Some(
            &crate::infrastructure::app_data::directory(&app)
                .map_err(|_| AppError::FilesystemRequestFailed)?,
        ),
        &project_id,
        task_id.as_deref(),
        root_path.as_deref(),
        path.as_deref().unwrap_or_default(),
    )
    .await?;
    let candidate = match path.as_deref() {
        Some(name) => workspace::user_path(&root, name)?,
        None => root,
    };
    let target =
        resolve_open_target(candidate, fallback_to_existing_ancestor.unwrap_or(false)).await?;
    if path.is_some() {
        let data = crate::infrastructure::app_data::directory(&app)
            .map_err(|_| AppError::FilesystemRequestFailed)?;
        workspace::check_user_target(&target, &data, true).await?;
    }
    workspace::open_path(&app_id, &target)
        .await
        .map_err(|error| match error {
            workspace::WorkspaceError::Io(ref io)
                if io.kind() == std::io::ErrorKind::PermissionDenied =>
            {
                AppError::Workspace(error)
            }
            _ => AppError::FileOpenApplicationFailed,
        })?;
    Ok(json!({"appId": app_id, "path": target.to_string_lossy()}))
}

async fn resolve_open_target(
    candidate: PathBuf,
    fallback_to_existing_ancestor: bool,
) -> Result<PathBuf, AppError> {
    let mut current = candidate;
    loop {
        match tokio::fs::canonicalize(&current).await {
            Ok(resolved) => return Ok(resolved),
            Err(error)
                if fallback_to_existing_ancestor
                    && error.kind() == std::io::ErrorKind::NotFound =>
            {
                // 生成失败可能连目标目录都未创建，回退到最近存在的祖先。
                current = current
                    .parent()
                    .filter(|parent| *parent != current)
                    .map(Path::to_path_buf)
                    .ok_or(AppError::FileOpenTargetUnavailable)?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                return Err(AppError::Workspace(error.into()));
            }
            Err(_) => return Err(AppError::FileOpenTargetUnavailable),
        }
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn open_task_attachment(
    app: AppHandle,
    project_id: String,
    task_id: String,
    attachment_id: String,
    agent_runtime: Option<String>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    super::search_commands::require_acp(agent_runtime.as_deref())?;
    let directory = crate::infrastructure::app_data::directory(&app)
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    let catalog = crate::infrastructure::local_catalog::LocalCatalog::at(&directory)?;
    let task = catalog.owned_task(&project_id, &task_id).await?;
    // 导出由共享宿主再次校验附件归属，只向系统 opener 交付受控临时副本。
    let exported = state
        .acp
        .host
        .request(
            &app,
            "attachment.export",
            Some(
                codexly_service::acp_workspace::Access::Managed(&directory)
                    .task(&catalog, &task)
                    .await?
                    .0,
            ),
            json!({"taskId":task_id,"attachmentId":attachment_id}),
        )
        .await?;
    let path = exported["path"]
        .as_str()
        .ok_or(AppError::FilesystemRequestFailed)?;
    workspace::open_path("system-default", Path::new(path))
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)?;
    Ok(json!({"attachmentId":attachment_id,"status":"opened"}))
}

#[cfg(test)]
mod tests {
    use std::{
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    use super::{external_url, resolve_open_target};

    #[test]
    fn external_links_only_accept_web_urls() {
        for url in [
            "https://example.org/login?code=a%2Bb#next",
            "http://localhost:3000/",
        ] {
            assert_eq!(external_url(url).unwrap().as_str(), url);
        }
        for input in [
            "file:///etc/hosts",
            "javascript:alert(1)",
            "mailto:a@b",
            "tauri://localhost",
            "https://",
            "/tmp/file",
            "--help",
        ] {
            assert!(external_url(input).is_none(), "{input}");
        }
    }

    #[tokio::test]
    async fn missing_open_target_should_return_an_actionable_error() {
        let error = resolve_open_target(test_directory("missing-file"), false)
            .await
            .unwrap_err();
        assert_eq!(
            serde_json::to_value(error).unwrap()["code"],
            "FILE_OPEN_TARGET_UNAVAILABLE"
        );
    }

    #[tokio::test]
    async fn system_default_should_resolve_office_files_without_a_project_root() {
        let directory = test_directory("office-external");
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let file = directory.join("中文 报表.xlsx");
        tokio::fs::write(&file, b"PK\x03\x04").await.unwrap();
        let result = resolve_open_target(file.clone(), false).await;
        let expected = tokio::fs::canonicalize(file).await.unwrap();
        tokio::fs::remove_dir_all(directory).await.unwrap();
        assert_eq!(result.unwrap(), expected);
    }

    fn test_directory(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after Unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("codeagent-{name}-{nonce}"))
    }

    #[tokio::test]
    async fn containing_folder_should_fall_back_to_existing_workspace_ancestor() {
        let root = test_directory("open-containing-folder");
        tokio::fs::create_dir_all(&root)
            .await
            .expect("test root should be created");
        let root = tokio::fs::canonicalize(&root)
            .await
            .expect("test root should resolve");

        let target = resolve_open_target(root.join("missing/output"), true)
            .await
            .expect("missing folder should fall back to the managed workspace");

        assert_eq!(target, root);
        tokio::fs::remove_dir_all(&root)
            .await
            .expect("test root should be removed");
    }
}
