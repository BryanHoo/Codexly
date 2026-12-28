use crate::{Error, Result, session::Directory};
use futures_util::StreamExt;
use reqwest::{Client, Method, Response, Url};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    process::Command,
    sync::Mutex,
    time::{sleep, timeout},
};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    sync::CancellationToken,
};

pub fn failure(message: impl Into<String>) -> Error {
    Error::new(-32603, message)
}
fn unavailable<T>(_: T) -> Error {
    failure("CodeFree O 服务连接失败")
}

pub fn command() -> Command {
    let mut cmd =
        Command::new(env::var_os("CODEFREE_O_PATH").unwrap_or_else(|| "codefree-o".into()));
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd.kill_on_drop(true);
    cmd
}

pub struct Server {
    pub version: String,
    pub exited: CancellationToken,
    pub catalogs: Mutex<HashMap<PathBuf, Directory>>,
    authenticated: AtomicBool,
    http: Client,
    base: Url,
    password: String,
    process: tokio::task::JoinHandle<()>,
    #[cfg(unix)]
    group: Option<nix::unistd::Pid>,
    #[cfg(windows)]
    _job: windows_process_platform::TerminalJob,
}

impl Drop for Server {
    fn drop(&mut self) {
        // 托管进程始终留在宿主的进程组。独立启动时还要回收 serve 启动的工具。
        #[cfg(unix)]
        if let Some(group) = self.group {
            let _ = nix::sys::signal::killpg(group, nix::sys::signal::Signal::SIGKILL);
        }
        self.process.abort();
    }
}

impl Server {
    pub async fn start(cwd: &Path, allow_signed_out: bool) -> Result<Arc<Self>> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(unavailable)?;
        let password = bytes.iter().map(|v| format!("{v:02x}")).collect::<String>();
        let http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(unavailable)?;
        let mut cmd = command();
        #[cfg(unix)]
        let standalone = env::var_os("CODEXLY_ACP_LIFETIME_SOCKET").is_none();
        #[cfg(unix)]
        if standalone {
            cmd.process_group(0);
        }
        // 旧配置可能带 acp/serve 子命令，保留前面的包装程序参数。凭据不经过命令行。
        let mut child = cmd
            .current_dir(cwd)
            .args(
                env::args_os()
                    .skip(1)
                    .take_while(|v| v != "acp" && v != "serve"),
            )
            .args(["serve", "--hostname", "127.0.0.1", "--port", "0"])
            .env("OPENCODE_SERVER_USERNAME", "codexly")
            .env("OPENCODE_SERVER_PASSWORD", &password)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(unavailable)?;
        let pid = child.id().ok_or_else(Error::internal_error)?;
        #[cfg(windows)]
        let job = windows_process_platform::TerminalJob::assign(pid).map_err(unavailable)?;
        let mut lines = FramedRead::new(
            child.stdout.take().ok_or_else(Error::internal_error)?,
            LinesCodec::new_with_max_length(64 * 1024),
        );
        let port = timeout(Duration::from_secs(12), async {
            while let Some(Ok(line)) = lines.next().await {
                if let Some((_, port)) = line
                    .trim_end()
                    .to_ascii_lowercase()
                    .rsplit_once("listening on http://127.0.0.1:")
                    && let Ok(port) = port.parse::<u16>()
                    && port != 0
                {
                    return Ok(port);
                }
            }
            Err(unavailable(()))
        })
        .await
        .map_err(|_| failure("CodeFree O 服务启动超时，请重试"))??;
        let base = Url::parse(&format!("http://127.0.0.1:{port}")).map_err(unavailable)?;
        let exited = CancellationToken::new();
        let done = exited.clone();
        let process = tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {}
                _ = async { while lines.next().await.is_some() {} } => { let _ = child.wait().await; }
            }
            done.cancel();
        });
        let mut server = Self {
            version: String::new(),
            authenticated: AtomicBool::new(false),
            catalogs: Mutex::default(),
            http,
            base,
            password,
            exited,
            process,
            #[cfg(unix)]
            group: standalone.then(|| nix::unistd::Pid::from_raw(pid as i32)),
            #[cfg(windows)]
            _job: job,
        };
        for (path, stage) in [
            ("/global/health", "服务健康检查"),
            ("/codefree/auth/status", "登录状态检查"),
        ] {
            let result = timeout(Duration::from_secs(4), server.get(path, cwd))
                .await
                .map_err(|_| failure(format!("CodeFree O {stage}超时，请重试")))??;
            if path == "/global/health" {
                server.version = result["version"].as_str().unwrap_or_default().to_owned();
            } else {
                server
                    .authenticated
                    .store(result["authenticated"] == true, Ordering::Relaxed);
            }
        }
        if !allow_signed_out {
            server.check_auth()?;
        }
        Ok(Arc::new(server))
    }

    pub fn signed_in(&self) -> bool {
        self.authenticated.load(Ordering::Relaxed)
    }

    pub fn supports_steering(&self) -> bool {
        // 只为实测过的原生执行循环声明引导，覆盖 CLI 路径时不能假定其他版本的 noReply 语义一致。
        self.version == "1.13.0"
    }

    pub fn check_auth(&self) -> Result<()> {
        if self.signed_in() {
            Ok(())
        } else {
            Err(Error::auth_required())
        }
    }

    pub async fn authenticate(&self, cwd: &Path, login: bool) -> Result<()> {
        if login && self.signed_in() {
            return Ok(());
        }
        let path = if login {
            "/codefree/auth/login"
        } else {
            "/codefree/auth/logout"
        };
        let mut status = self.post(path, cwd, &json!({})).await?;
        let mut offered = false;
        while login && status["authenticated"] != true && status["login"]["state"] == "running" {
            // 回调端口由本次 serve 持有，链接只送到当前客户端的 stderr。
            if !offered
                && let Some(url) = status["login"]["authUrl"].as_str()
                && !url.chars().any(char::is_control)
            {
                eprintln!("{url}");
                offered = true;
            }
            sleep(Duration::from_millis(400)).await;
            status = self.get("/codefree/auth/status", cwd).await?;
        }
        if status["authenticated"] != login {
            return Err(if login {
                Error::auth_required()
            } else {
                failure("CodeFree O 未确认退出")
            });
        }
        self.authenticated.store(login, Ordering::Relaxed);
        // 身份变化使旧缓存失效，但不能撤掉正在释放目录的屏障。
        self.catalogs
            .lock()
            .await
            .retain(|_, dir| matches!(dir, Directory::Disposing(_)));
        Ok(())
    }

    pub async fn request(
        &self,
        method: Method,
        path: &str,
        cwd: &Path,
        body: Option<&Value>,
    ) -> Result<Response> {
        let mut url = self.base.clone();
        url.set_path(path);
        if !cwd.as_os_str().is_empty() {
            url.query_pairs_mut()
                .append_pair("directory", &cwd.to_string_lossy());
        }
        self.send(method, url, body).await
    }

    pub async fn list(&self, cwd: &Path, cursor: Option<&str>) -> Result<Value> {
        let mut url = self.base.clone();
        url.set_path("/api/session");
        url.set_query(Some("limit=100&order=desc"));
        if let Some(cursor) = cursor {
            url.query_pairs_mut().append_pair("cursor", cursor);
        }
        if !cwd.as_os_str().is_empty() {
            url.query_pairs_mut()
                .append_pair("directory", &cwd.to_string_lossy());
        }
        let res = self.send(Method::GET, url, None).await?;
        decode(res).await
    }

    async fn send(&self, method: Method, url: Url, body: Option<&Value>) -> Result<Response> {
        let delete = method == Method::DELETE;
        let prompt = method == Method::POST
            && (url.path().ends_with("/prompt_async") || url.path().ends_with("/command"));
        let mut req = self
            .http
            .request(method, url)
            .basic_auth("codexly", Some(&self.password))
            .header("content-type", "application/json");
        if let Some(body) = body {
            req = req.body(serde_json::to_vec(body)?);
        }
        let mut res = req.send().await.map_err(unavailable)?;
        let status = res.status();
        if status.is_success() || (delete && status == 404) {
            return Ok(res);
        }
        let content_type = res
            .headers()
            .get("content-type")
            .and_then(|s| s.to_str().ok())
            .unwrap_or("");
        let json = content_type.contains("json");
        // 只披露模型返回的结构化错误或升级提示，其他诊断可能包含账号和目录信息。
        if prompt && (json || (status == 426 && content_type.starts_with("text/plain"))) {
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(unavailable)? {
                if bytes.len() + chunk.len() > 8192 {
                    return Err(unavailable(()));
                }
                bytes.extend_from_slice(&chunk);
            }
            let value = if json {
                serde_json::from_slice(&bytes).unwrap_or_default()
            } else {
                Value::String(String::from_utf8_lossy(&bytes).into_owned())
            };
            if let Some(message) = error_message(&value) {
                return Err(failure(message));
            }
        }
        Err(failure(format!("CodeFree O 返回 HTTP {}", status.as_u16())))
    }

    pub async fn get(&self, path: &str, cwd: &Path) -> Result<Value> {
        decode(self.request(Method::GET, path, cwd, None).await?).await
    }
    pub async fn post(&self, path: &str, cwd: &Path, body: &Value) -> Result<Value> {
        decode(self.request(Method::POST, path, cwd, Some(body)).await?).await
    }
}

pub async fn decode(res: Response) -> Result<Value> {
    serde_json::from_slice(&res.bytes().await.map_err(unavailable)?).map_err(unavailable)
}

pub fn error_message(error: &Value) -> Option<String> {
    let data = &error["data"];
    let response: Value = data["responseBody"]
        .as_str()
        .filter(|s| s.len() <= 8192)
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    [
        &response["error"]["message"],
        &response["message"],
        &data["message"],
        &error["error"]["message"],
        &error["message"],
        &error["error"],
        error,
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(str::trim)
    .find(|s| !s.is_empty())
    .map(|s| s[..s.floor_char_boundary(8192.min(s.len()))].to_owned())
}
