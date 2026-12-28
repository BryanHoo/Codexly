#[cfg(test)]
mod acp_policy_tests;
#[cfg(test)]
mod acp_tests;
mod process;
#[cfg(test)]
mod tests;
mod transport;
mod workers;

use crate::application::{error::AppError, state::AppState};
use crate::infrastructure::acp_runtime::AcpRuntimePaths;
use crate::infrastructure::diagnostics::{self, DiagnosticLevel};
use crate::infrastructure::local_catalog::LocalCatalog;
pub(super) use codexly_service::acp_link::cancellable_acp_request;
use codexly_service::acp_link::{AcpLink, Route};
use serde_json::{Value, json};
use std::{process::Stdio, sync::Arc, time::Duration};
use tauri::{AppHandle, Manager};
use tokio::{
    process::Command,
    sync::{Mutex, mpsc},
    task::JoinSet,
    time::{Instant, timeout_at},
};
use tokio_util::sync::CancellationToken;
use transport::{LANES, Transport};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);
pub fn normalize_item(item: &mut Value) {
    if item["type"] == "reasoning" {
        // ACP 公开 thought 已投影为 summary；旧 Claude 思考仍保留原公开 content 回退。
        let text = item["summary"]
            .as_str()
            .filter(|text| !text.is_empty())
            .or_else(|| item["content"].as_str())
            .unwrap_or_default()
            .to_owned();
        let id = item["id"].clone();
        *item = json!({"id":id,"type":"reasoning","text":text});
    }
    super::acp_view::normalize_file_change(item);
}
pub fn normalize_event(event: &mut Value) {
    if event["type"] == "reasoning.delta" {
        event["payload"] = json!({"delta":event["payload"]["delta"]});
    }
    if let Some(item) = event.pointer_mut("/payload/item") {
        normalize_item(item);
    }
    if let Some(items) = event
        .pointer_mut("/payload/turn/items")
        .and_then(Value::as_array_mut)
    {
        for item in items {
            normalize_item(item);
        }
    }
}

#[derive(Default)]
pub struct AcpHostManager {
    link: Arc<AcpLink>,
    ipc: Mutex<Option<tokio::task::JoinHandle<()>>>,
    host: Mutex<Option<Arc<AcpHost>>>,
    closing: CancellationToken,
    acp_runtime: crate::infrastructure::acp_runtime::AcpRuntimeManager,
}
struct AcpHost {
    transport: Arc<Transport>,
    finished: CancellationToken,
}

// 在主程序入口固定时间，重建 ACP 子进程时沿用同一个版本切换边界。
pub(crate) fn app_started_at_ms() -> u128 {
    static START: std::sync::OnceLock<u128> = std::sync::OnceLock::new();
    *START.get_or_init(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    })
}

fn host_command(
    paths: AcpRuntimePaths,
    app_data: &std::path::Path,
    runtime_path: Option<&std::ffi::OsStr>,
) -> Command {
    let mut command = Command::new(paths.host);
    command
        .arg(app_data.join("engines/acp"))
        // 这些目录由应用装配提供，Agent 不能替换宿主的作用域。
        .arg(app_data);
    if let Some(path) = runtime_path {
        command.env("PATH", path);
    }
    command.env("CODEXLY_APPLICATION_GENERATION", "1");
    command.env("CODEXLY_APP_STARTED_AT_MS", app_started_at_ms().to_string());
    command
}

impl AcpHostManager {
    async fn ensure(&self, app: &AppHandle) -> Result<Arc<AcpHost>, AppError> {
        let host = {
            let mut current = self.host.lock().await;
            if self.closing.is_cancelled() {
                return Err(AppError::AcpHostUnavailable);
            }
            let alive = current
                .as_ref()
                .is_some_and(|host| !host.transport.stopped.is_cancelled());
            if !alive {
                // 等待收尾的请求可能超时，保留旧句柄让下次请求仍能等到目录恢复完成。
                if let Some(old) = current.as_ref() {
                    old.close().await;
                }
                let resources = crate::infrastructure::bundled_runtime::root(app)?;
                let paths = self
                    .acp_runtime
                    .prepare_sidecar(
                        &resources,
                        &crate::infrastructure::bundled_runtime::acp_host()?,
                    )
                    .await
                    .map_err(failure)?;
                *current = Some(Arc::new(
                    AcpHost::start(app, paths, self.link.clone()).await?,
                ));
            }
            Arc::clone(current.as_ref().ok_or(AppError::AcpHostUnavailable)?)
        };
        Ok(host)
    }
    pub(super) async fn start_link(
        &self,
        app: &AppHandle,
        root: &std::path::Path,
    ) -> std::io::Result<()> {
        let target = app.clone();
        let source = app.clone();
        let job = self
            .link
            .start(
                root,
                move |request| {
                    let app = target.clone();
                    async move {
                        let state = app.state::<AppState>();
                        let host = state
                            .acp
                            .host
                            .ensure(&app)
                            .await
                            .map_err(|_| std::io::ErrorKind::BrokenPipe)?;
                        host.transport
                            .write(&request, Instant::now() + REQUEST_TIMEOUT)
                            .await
                            .map_err(std::io::Error::other)
                    }
                },
                move |frame| {
                    let app = source.clone();
                    async move {
                        let state = app.state::<AppState>();
                        let Some(mut msg) = frame else {
                            state.invalidate_events().await;
                            return Value::Null;
                        };
                        if let Some(project) = msg["snapshotProjectId"].as_str().map(str::to_owned)
                        {
                            msg["result"] =
                                snapshot_response(&state, &project, msg["result"].take()).await;
                        } else if let Some(project) = msg["projectId"].as_str()
                            && msg["event"].is_object()
                        {
                            // 另一端刚创建的任务可能先收到增量，再收到目录通知。
                            if let Some(task) = msg["event"]["taskId"].as_str() {
                                state.remember_tasks(project, [task]).await;
                            }
                            state
                                .publish_acp_event(Some(&app), msg["event"].take(), || {})
                                .await;
                        }
                        msg
                    }
                },
            )
            .await?;
        *self.ipc.lock().await = Some(job);
        Ok(())
    }
    pub(super) async fn release_project(&self, app: &AppHandle, id: &str) {
        if self.link.is_owner() && self.host.lock().await.is_none() {
            return;
        }
        // 删除已提交。断线或清理超时不能把成功的删除报告为失败。
        let release = self.request(app, "project.release", None, json!({"projectId":id}));
        if tokio::time::timeout(Duration::from_secs(3), release)
            .await
            .is_err()
        {
            diagnostics::record_error(
                "acp_project_release_timeout",
                "ACP project release timed out",
            );
        }
    }

    pub async fn request(
        &self,
        app: &AppHandle,
        method: &str,
        scope: Option<Value>,
        params: Value,
    ) -> Result<Value, AppError> {
        if self.closing.is_cancelled() {
            return Err(AppError::AcpHostUnavailable);
        }
        // 从管理器排队开始计算同一个绝对时限；启动、写入和等待响应都不得重置计时。
        // Agent 安装与认证需要等待外部进程，普通会话沿用默认时限。
        let deadline = Instant::now()
            + if matches!(
                method,
                "agent.authenticate"
                    | "application.generate"
                    | "agents.list"
                    | "agents.install"
                    | "agents.remove"
            ) {
                Duration::from_secs(360)
            } else {
                REQUEST_TIMEOUT
            };
        let operation = async {
            let mut message = match self
                .link
                .route(json!({"method":method,"scope":scope,"params":params}))
                .await
                .map_err(failure)?
            {
                Route::Reply(mut msg) => {
                    return match msg["error"].as_str() {
                        Some(code) => Err(failure(code)),
                        None if msg.get("result").is_some() => Ok(msg["result"].take()),
                        None => Err(AppError::AcpHostUnavailable),
                    };
                }
                Route::Local(message) => message,
            };
            let host = self.ensure(app).await?;
            let scope = (!message["scope"].is_null()).then(|| message["scope"].take());
            let params = message["params"].take();
            host.transport
                .request_acp(method, scope, params, deadline)
                .await
                .map_err(failure)
        };
        let result = match timeout_at(deadline, operation).await {
            Ok(result) => result,
            Err(_) => Err(failure("ACP host request timed out")),
        };
        if let Err(error) = &result {
            // 方法名来自原生调用点。请求参数和宿主返回的任意错误文本不写入日志。
            let reason = match error {
                AppError::Acp(message) if message == "ACP host request timed out" => "timeout",
                AppError::Acp(message) if message == "ACP host disconnected" => "disconnected",
                AppError::Acp(message) if message.starts_with("ACP_HOST_") => "host_rejected",
                _ => "request_failed",
            };
            diagnostics::record(
                DiagnosticLevel::Warn,
                "acp_host_request_failed",
                None,
                [
                    ("method".to_owned(), json!(method)),
                    ("code".to_owned(), json!(reason)),
                ]
                .into(),
            );
        }
        result
    }

    pub async fn close(&self) {
        // IPC 在宿主收尾期间继续持锁。先阻止已路由和对端转发的请求重新启动宿主。
        self.closing.cancel();
        if let Some(host) = self.host.lock().await.take() {
            host.close().await;
        }
        if let Some(job) = self.ipc.lock().await.take() {
            job.abort();
            let _ = job.await;
        }
    }
}

fn failure(error: impl std::fmt::Display) -> AppError {
    AppError::Acp(error.to_string())
}

impl AcpHost {
    async fn start(
        app: &AppHandle,
        paths: AcpRuntimePaths,
        link: Arc<AcpLink>,
    ) -> Result<Self, AppError> {
        let app_data = crate::infrastructure::app_data::directory(app).map_err(failure)?;
        let catalog = LocalCatalog::at(&app_data)?;
        // Windows 原生层补充注册表 PATH，Unix Shell 路径由共享 ACP 宿主探测并在刷新时更新。
        let runtime_path = crate::infrastructure::runtime_path::resolve_runtime_path();
        let mut command = host_command(paths, &app_data, runtime_path.as_deref());
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let process_guard =
            codexly_service::acp_process::ProcessGuard::configure(&mut command, process::report)
                .map_err(failure)?;
        let mut child = command.spawn().map_err(failure)?;
        let process_guard = process_guard.attach(&child).map_err(failure)?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| failure("ACP host stdin unavailable"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| failure("ACP host stdout unavailable"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| failure("ACP host stderr unavailable"))?;
        let (transport, writes) = Transport::with_link(link);
        let (catalog_sender, catalog_receiver) = mpsc::channel(64);
        let mut tasks = JoinSet::new();
        tasks.spawn(transport::writer_loop(
            stdin,
            writes,
            Arc::clone(&transport),
        ));
        let catalog_worker = tokio::spawn(workers::catalog_loop(
            catalog_receiver,
            catalog.clone(),
            Arc::clone(&transport),
        ));
        let tail: workers::StderrTail = Arc::default();
        let mut stderr_task = tokio::spawn(workers::stderr_loop(stderr, Arc::clone(&tail)));
        let mut lanes = Vec::with_capacity(LANES);
        for _ in 0..LANES {
            let (sender, receiver) = mpsc::channel(64);
            lanes.push(sender);
            tasks.spawn(workers::event_loop(
                receiver,
                app.clone(),
                Arc::clone(&transport),
            ));
        }
        tasks.spawn(transport::reader_loop(
            stdout,
            Arc::clone(&transport),
            catalog_sender,
            lanes,
        ));
        let finished = CancellationToken::new();
        let host = Self {
            transport: Arc::clone(&transport),
            finished: finished.clone(),
        };
        let app = app.clone();
        // 唯一监督任务拥有全部固定 worker。任何 worker 退出/崩溃都使宿主失效并回收进程。
        tokio::spawn(async move {
            transport
                .supervise(tasks, catalog_worker, child, process_guard)
                .await;
            // 进程退出码和 stderr 的最后一批诊断可能先后到达，排空后再取尾部摘要。
            if tokio::time::timeout(Duration::from_secs(1), &mut stderr_task)
                .await
                .is_err()
            {
                stderr_task.abort();
            }
            let diagnostic = tail
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .cloned()
                .collect::<Vec<_>>()
                .join("; ");
            if !diagnostic.is_empty() {
                crate::infrastructure::diagnostics::record_error(
                    "acp_host_stderr_tail",
                    diagnostic,
                );
            }
            workers::recover_host_exit(&app.state::<AppState>(), catalog, &transport).await;
            finished.cancel();
        });
        Ok(host)
    }

    async fn close(&self) {
        self.transport.close("ACP host closed");
        self.finished.cancelled().await;
    }
}

impl Drop for AcpHost {
    fn drop(&mut self) {
        self.transport.close("ACP host released");
    }
}

pub(super) async fn snapshot_response(
    state: &AppState,
    project: &str,
    mut snapshot: Value,
) -> Value {
    if snapshot["runtime"] == "acp"
        && let Some(turns) = snapshot["turns"].as_array_mut()
    {
        for turn in turns {
            super::acp_view::normalize_turn(turn);
        }
    }
    let sequence = state.project_sequence(project).await;
    json!({"snapshot":snapshot,"checkpoint":{"sequence":sequence,
        "sessionId":crate::application::state::runtime_session_id()}})
}
