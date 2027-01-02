//! 桌面只拥有自己派生的 Web 入口。入口通过匿名管道复用本机网页的设置流程，
//! 不探测其他端口，也不向 WebView 暴露可执行文件路径、后台凭据或进程句柄。
use super::{daemon_transport, error::AppError};
use crate::infrastructure::{atomic_file, diagnostics};
use codexly_daemon_client::{self as ipc, DesktopWeb};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{io, path::PathBuf, process::Stdio, time::Duration};
use tauri::{AppHandle, Manager, ipc::Response};
use tokio::{
    fs,
    process::{Child, Command},
    sync::Mutex,
    time::timeout,
};

pub(crate) struct WebAccess {
    binary: PathBuf,
    startup: DesktopWeb,
    marker: PathBuf,
    child: Mutex<Option<Child>>,
}

#[derive(Deserialize)]
struct Reply {
    status: u16,
    body: Value,
}

impl Reply {
    fn disabled() -> Self {
        Self {
            status: 200,
            body: json!({"enabled":false}),
        }
    }

    fn error(status: u16, code: &str) -> Self {
        Self {
            status,
            body: json!({"code":code,"message":"Web service unavailable","retryable":false}),
        }
    }
}

enum Action {
    Status,
    Enable(bool),
    Update(Value),
}

fn action(method: &str, input: &[u8]) -> Option<Action> {
    match method {
        "GET" if input.is_empty() => Some(Action::Status),
        "PATCH" if input.len() <= 4096 => {
            let value: Value = serde_json::from_slice(input).ok()?;
            let fields = value.as_object()?;
            if let Some(enabled) = fields.get("enabled") {
                return (fields.len() == 1).then_some(Action::Enable(enabled.as_bool()?));
            }
            fields
                .contains_key("revision")
                .then_some(Action::Update(value))
        }
        _ => None,
    }
}

impl WebAccess {
    pub fn new(binary: PathBuf, startup: DesktopWeb) -> Self {
        let marker = startup
            .runtime
            .application_directory
            .join(".desktop-web-enabled");
        Self {
            binary,
            startup,
            marker,
            child: Mutex::default(),
        }
    }

    async fn launch(&self) -> io::Result<(Child, Reply)> {
        let mut command = Command::new(&self.binary);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let mut child = command
            .arg("--desktop-web")
            .env_remove("CODEXLY_LAN_PASSWORD")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        timeout(
            Duration::from_secs(10),
            ipc::write(
                child.stdin.as_mut().ok_or(io::ErrorKind::BrokenPipe)?,
                &self.startup,
            ),
        )
        .await??;
        let first = exchange(&mut child, &Value::Null).await?;
        if first.status != 200 || first.body["enabled"] != true {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok((child, first))
    }

    async fn restore(&self) -> io::Result<()> {
        let mut child = self.child.lock().await;
        if child.is_some() {
            return Ok(());
        }
        let meta = match fs::symlink_metadata(&self.marker).await {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        if !meta.is_file() || meta.len() != 1 || fs::read(&self.marker).await? != b"1" {
            return Err(io::ErrorKind::InvalidData.into());
        }
        *child = Some(self.launch().await?.0);
        Ok(())
    }

    async fn execute(&self, action: Action) -> io::Result<Reply> {
        let mut child = self.child.lock().await;
        if let Some(process) = child.as_mut()
            && process.try_wait()?.is_some()
        {
            *child = None;
        }
        match action {
            Action::Enable(false) => {
                if child.is_some() {
                    match fs::remove_file(&self.marker).await {
                        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                        _ => {}
                    }
                    stop(child.take()).await?;
                }
                Ok(Reply::disabled())
            }
            Action::Enable(true) if child.is_none() => {
                // 入口实际就绪后才记住开关。保存失败时局部子进程随作用域退出，不留失管的监听。
                let (process, reply) = self.launch().await?;
                atomic_file::write_bytes(&self.marker, b"1".to_vec()).await?;
                *child = Some(process);
                Ok(reply)
            }
            Action::Update(_) if child.is_none() => Ok(Reply::error(409, "WEB_ACCESS_CONFLICT")),
            _ => {
                let Some(mut process) = child.take() else {
                    return Ok(Reply::disabled());
                };
                let input = match action {
                    Action::Update(value) => value,
                    _ => Value::Null,
                };
                // 管道无请求 ID。超时或中断后丢弃该进程，禁止把旧回包交给下一次设置请求。
                let reply = exchange(&mut process, &input).await?;
                *child = Some(process);
                Ok(reply)
            }
        }
    }

    pub(super) async fn request(&self, method: &str, input: &[u8]) -> Result<Response, AppError> {
        let reply = match action(method, input) {
            None => Reply::error(400, "INVALID_REQUEST"),
            Some(action) => self
                .execute(action)
                .await
                .unwrap_or_else(|_| Reply::error(503, "WEB_ACCESS_UNAVAILABLE")),
        };
        let body =
            serde_json::to_vec(&reply.body).map_err(|_| AppError::FilesystemRequestFailed)?;
        Ok(daemon_transport::response(reply.status, &body))
    }

    pub(super) async fn shutdown(&self) {
        // 应用退出和安装更新保留启用标记，下次启动时恢复；关闭窗口到托盘不走此路径。
        let _ = stop(self.child.lock().await.take()).await;
    }
}

async fn exchange(child: &mut Child, input: &Value) -> io::Result<Reply> {
    timeout(Duration::from_secs(20), async {
        ipc::write(
            child.stdin.as_mut().ok_or(io::ErrorKind::BrokenPipe)?,
            input,
        )
        .await?;
        ipc::read(child.stdout.as_mut().ok_or(io::ErrorKind::BrokenPipe)?).await
    })
    .await?
}

async fn stop(child: Option<Child>) -> io::Result<()> {
    if let Some(mut child) = child {
        drop(child.stdin.take());
        match timeout(Duration::from_secs(2), child.wait()).await {
            Ok(result) => {
                result?;
            }
            Err(_) => child.kill().await?,
        }
    }
    Ok(())
}

pub(crate) fn restore(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(e) = app.state::<WebAccess>().restore().await {
            // 启动 Web 失败不阻塞桌面工作台，用户可在设置中重试。只记录错误分类。
            diagnostics::record_error("desktop_web_start_failed", e.kind());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_only_accepts_separate_service_or_gateway_changes() {
        assert!(matches!(action("GET", b""), Some(Action::Status)));
        assert!(matches!(
            action("PATCH", br#"{"enabled":true}"#),
            Some(Action::Enable(true))
        ));
        assert!(matches!(
            action("PATCH", br#"{"revision":"r","lanEnabled":false}"#),
            Some(Action::Update(_))
        ));
        for data in [
            r#"{"enabled":false,"revision":"r"}"#,
            r#"{"enabled":"true"}"#,
            r#"{"password":"test"}"#,
            "null",
            "[]",
        ] {
            assert!(action("PATCH", data.as_bytes()).is_none());
        }
        assert!(action("GET", b"{}").is_none());
        assert!(action("POST", b"{}").is_none());
        assert!(action("PATCH", &[0; 4097]).is_none());
    }
}
