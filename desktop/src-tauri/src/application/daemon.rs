//! Tauri 仅管理本机连接和原生呈现。后台拥有数据库、宿主和调度器，窗口销毁只释放订阅。
use super::{
    desktop_pet_commands, error::AppError, notification_commands, state::AppState, tray_commands,
};
use crate::infrastructure::{
    acp_runtime::AcpRuntimeManager, app_data, bundled_runtime, diagnostics, runtime_path,
};
use codexly_daemon_client::{
    Bootstrap,
    local::{Client, Frame},
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{collections::BTreeMap, io, sync::Arc, time::Duration};
use tauri::{AppHandle, Manager, http::Request};

#[derive(Clone)]
pub struct Daemon(pub Arc<Client>);

pub async fn connect(app: &AppHandle) -> io::Result<()> {
    let directory = app_data::directory(app)?;
    let legacy_directories = app_data::legacy_directories(app)?;
    let failed = |_: AppError| io::Error::other("Codexly runtime unavailable");
    let binary = bundled_runtime::sidecar("codexly-daemon").map_err(failed)?;
    let file = tokio::fs::symlink_metadata(&binary).await?;
    if !file.is_file() || file.len() == 0 {
        return Err(io::Error::other("Invalid daemon sidecar"));
    }
    let runtime = bundled_runtime::root(app).map_err(failed)?;
    let host = AcpRuntimeManager::default()
        .prepare_sidecar(
            &runtime,
            &bundled_runtime::sidecar("acp-host").map_err(failed)?,
        )
        .await
        .map_err(io::Error::other)?
        .host;
    let bootstrap = Bootstrap {
        application_directory: directory,
        migrate_instructions: !legacy_directories.is_empty(),
        legacy_directories,
        acp_host: host,
        acp_host_script: None,
        managed_path: runtime_path::resolve_runtime_path().and_then(|p| p.into_string().ok()),
        idle_timeout_ms: None,
    };
    let client = Client::new(binary.clone(), bootstrap.clone());
    let daemon = Daemon(Arc::new(client));
    // 启动对话框需要区分后台权限、旧版占锁和版本不兼容。业务请求仍向 WebView 返回统一错误。
    let health: Value = daemon.request("GET", "/v1/health", Vec::new()).await?;
    if health["status"] != "ok" || health["version"] != 1 {
        return Err(io::Error::other("Unsupported Codexly daemon version"));
    }
    app.manage(daemon);
    app.manage(super::web_access::WebAccess::new(
        binary,
        codexly_daemon_client::DesktopWeb {
            runtime: bootstrap,
            static_root: runtime.with_file_name("web"),
        },
    ));
    super::web_access::restore(app.clone());
    Ok(())
}

impl Daemon {
    async fn request<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        data: Vec<u8>,
    ) -> io::Result<T> {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(data)
            .map_err(io::Error::other)?;
        let response = self.0.request(request).await?;
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "Codexly 后台返回 {}",
                response.status()
            )));
        }
        Ok(serde_json::from_slice(response.body())?)
    }
    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, AppError> {
        self.request("GET", path, Vec::new())
            .await
            .map_err(|_| AppError::FilesystemRequestFailed)
    }
    pub async fn json<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        data: impl Serialize,
    ) -> Result<T, AppError> {
        let body = serde_json::to_vec(&data).map_err(|_| AppError::FilesystemRequestFailed)?;
        self.request(method, path, body)
            .await
            .map_err(|_| AppError::FilesystemRequestFailed)
    }
    pub async fn download(&self, path: &str, destination: &std::path::Path) -> io::Result<()> {
        use crate::infrastructure::atomic_file;
        let parent = destination
            .parent()
            .ok_or(io::ErrorKind::InvalidInput)?
            .to_owned();
        let temp = tokio::task::spawn_blocking(move || atomic_file::create(&parent)).await??;
        let mut file = tokio::fs::File::from_std(temp.reopen()?);
        self.0.download(path, &mut file).await?;
        drop(file);
        // 收到完整响应后才原子替换，后台断开或历史读取失败不会破坏旧导出。
        let destination = destination.to_owned();
        tokio::task::spawn_blocking(move || atomic_file::publish(temp, &destination)).await?
    }
    pub async fn preferences(&self) -> Result<BTreeMap<String, String>, AppError> {
        Ok(self
            .get::<Option<_>>("/v1/system/preferences")
            .await?
            .unwrap_or_default())
    }
    pub async fn save_preferences(
        &self,
        updates: &BTreeMap<String, Option<String>>,
    ) -> Result<(), AppError> {
        self.json("PUT", "/v1/system/preferences", updates).await
    }
}

pub fn observe(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut delay = Duration::from_millis(250);
        loop {
            if let Ok(mut socket) = app.state::<Daemon>().0.subscribe("/v1/system/events").await {
                while let Ok(Frame::Text(text)) = socket.receive().await {
                    let Ok(message) = serde_json::from_str::<Value>(&text) else {
                        break;
                    };
                    delay = Duration::from_millis(250);
                    if let Err(error) = render(&app, message).await {
                        diagnostics::record_error("system_event_render_failed", error);
                    }
                }
            }
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(Duration::from_secs(10));
        }
    });
}

async fn render(app: &AppHandle, mut message: Value) -> Result<(), AppError> {
    let state = app.state::<AppState>();
    if message["data"].is_array() {
        let activities = serde_json::from_value(message["data"].take())
            .map_err(|_| AppError::FilesystemRequestFailed)?;
        let tasks = state.replace_activities(activities).await;
        if let Err(error) = tray_commands::render_tray_task_activities(app, &tasks) {
            diagnostics::record_error("runtime_event_tray_update_failed", error);
        }
        return desktop_pet_commands::render_desktop_pet_task_activities(app, &tasks).await;
    }
    if let Some(project) = message["removedProject"].as_str() {
        state.terminals.invalidate_project(project);
        let terminals = state.terminals.clone();
        let id = project.to_owned();
        tauri::async_runtime::spawn_blocking(move || terminals.close_project(&id))
            .await
            .map_err(|_| crate::domain::project_terminal::TerminalError::CleanupFailed)??;
        if message["permanent"] == true {
            super::terminal_project::remove_preferences(app, project).await?;
        }
    } else if message["notification"].is_object() {
        let notice = serde_json::from_value(message["notification"].take())
            .map_err(|_| AppError::FilesystemRequestFailed)?;
        if let (Some(project), Some(task)) =
            (message["projectId"].as_str(), message["taskId"].as_str())
        {
            notification_commands::observe_task_notification(
                app,
                notice,
                project,
                task,
                message["taskName"].as_str(),
            )
            .await;
        }
    }
    Ok(())
}

pub async fn acknowledge(app: &AppHandle, project: &str, task: &str) -> Result<(), AppError> {
    let Some(version) = app
        .state::<AppState>()
        .terminal_version(project, task)
        .await
    else {
        return Ok(());
    };
    // 点击时只确认当前展示过的终态版本，较晚到达的同任务新回合不会被清掉。
    app.state::<Daemon>()
        .json::<Value>(
            "POST",
            "/v1/tasks/activity/acknowledge",
            json!({"projectId":project,"taskId":task,"version":version}),
        )
        .await?;
    Ok(())
}
