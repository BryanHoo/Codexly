use super::*;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
};

const LIMIT: usize = 2 * 1024 * 1024;
const COPILOT: &str = "acp-github-copilot-cli";

// Copilot 使用 Content-Length 分帧。先限制头部和正文，再分配缓冲区，允许任意分块。
async fn copilot_frame(reader: &mut BufReader<ChildStdout>) -> Result<Value> {
    let mut header = String::new();
    let mut length = None;
    loop {
        let start = header.len();
        if reader
            .take(8192 - start as u64)
            .read_line(&mut header)
            .await
            .map_err(|_| FAILED)?
            == 0
        {
            return Err(FAILED);
        }
        let line = &header[start..];
        if line == "\r\n" {
            break;
        }
        let (key, value) = line.split_once(':').ok_or(FAILED)?;
        if key.eq_ignore_ascii_case("content-length") {
            if length.is_some() {
                return Err(FAILED);
            }
            length = Some(value.trim().parse::<usize>().map_err(|_| FAILED)?);
        }
    }
    let mut body = vec![0; length.filter(|n| *n <= LIMIT).ok_or(FAILED)?];
    reader.read_exact(&mut body).await.map_err(|_| FAILED)?;
    serde_json::from_slice(&body).map_err(|_| FAILED)
}

async fn query(engine: &str, child: &mut Child) -> Result<Value> {
    // 只交换账号控制帧，不创建会话，不发送提示词，不转发厂商日志。
    let frame = if engine == COPILOT {
        let mut input = child.stdin.take().ok_or(FAILED)?;
        let mut reader = BufReader::new(child.stdout.take().ok_or(FAILED)?);
        let body = r#"{"jsonrpc":"2.0","id":2,"method":"account.getQuota","params":{}}"#;
        let request = format!("Content-Length: {}\r\n\r\n{body}", body.len());
        input
            .write_all(request.as_bytes())
            .await
            .map_err(|_| FAILED)?;
        loop {
            let frame = copilot_frame(&mut reader).await?;
            if frame["id"] == 2 {
                break frame;
            }
        }
    } else {
        let client = codex::Client::connect(child, LIMIT, |frame, _| {
            // 只读连接不应出现需要用户决策的请求。
            if frame.get("id").is_some() {
                Err(FAILED)
            } else {
                Ok(())
            }
        })
        .await?;
        client.call("account/rateLimits/read", Value::Null).await?
    };
    if !frame["error"].is_null() {
        let message = frame["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if message.contains("authenticat") || message.contains("not logged in") {
            return Ok(unavailable("LOGIN_REQUIRED"));
        }
        return Err(FAILED);
    }
    let data = &frame["result"];
    if !data.is_object() {
        return Err(FAILED);
    }
    Ok(vendor::project(engine, data))
}

pub(crate) async fn read(engine: &str, record: &Value, cwd: &Path) -> Result<Value> {
    let dirs = discovery::directories().await;
    let command = if engine == COPILOT {
        let program = record["command"].as_str().ok_or(FAILED)?;
        let args = record["args"].as_array().ok_or(FAILED)?;
        if !args.last().is_some_and(|v| v == "--acp")
            && !Path::new(program)
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| {
                    s.eq_ignore_ascii_case("copilot") || s.eq_ignore_ascii_case("copilot.exe")
                })
        {
            return Ok(unavailable("UNSUPPORTED"));
        }
        let mut cmd = Command::new(program);
        cmd.args(
            args.iter()
                .filter_map(Value::as_str)
                .filter(|a| *a != "--acp"),
        )
        .args(["--headless", "--no-auto-update", "--stdio"]);
        cmd
    } else {
        if engine != "codex" {
            return Err(FAILED);
        }
        let program = if let Some(path) = native::variable(record, "CODEX_PATH") {
            Some(PathBuf::from(path))
        } else if let Some(revision) = record["managed"]["revision"].as_str() {
            let root = cwd.join("agents/runtimes/codex").join(revision);
            let entry = PathBuf::from(record["args"][0].as_str().ok_or(FAILED)?);
            spawn_blocking(move || install::codex_program(&root, &entry, false))
                .await
                .map_err(|_| FAILED)?
        } else {
            discovery::find(&[engine], &dirs).map(|p| p.0.into())
        };
        let Some(program) = program else {
            return Ok(unavailable("CLI_UNAVAILABLE"));
        };
        let mut cmd = Command::new(program);
        cmd.arg("app-server");
        cmd
    };
    let mut process = connection::spawn(command, record, cwd, &dirs, false)?;
    let child = process.child()?;
    let result = timeout(Duration::from_secs(15), query(engine, child)).await;
    process.shutdown().await;
    result.map_err(|_| FAILED)?
}
