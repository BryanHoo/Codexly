use super::*;
use codexly_service::acp_transport::read_frame;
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
    let mut input = child.stdin.take().ok_or(FAILED)?;
    let mut reader = BufReader::new(child.stdout.take().ok_or(FAILED)?);
    // 只交换账号控制帧，不创建会话，不发送提示词，不转发厂商日志。
    let request = match engine {
        COPILOT => {
            let body = r#"{"jsonrpc":"2.0","id":2,"method":"account.getQuota","params":{}}"#;
            format!("Content-Length: {}\r\n\r\n{body}", body.len())
        }
        "claude" => format!(
            "{}\n",
            json!({"type":"control_request","request_id":"quota","request":{"subtype":"get_usage","skip_behaviors":true}})
        ),
        _ => format!(
            "{}\n",
            json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"codexly","version":"1"}}})
        ),
    };
    input
        .write_all(request.as_bytes())
        .await
        .map_err(|_| FAILED)?;
    let mut initialized = engine != "codex";
    let mut line = Vec::new();
    loop {
        let frame = if engine == COPILOT {
            copilot_frame(&mut reader).await?
        } else {
            read_frame(&mut reader, &mut line, LIMIT)
                .await
                .map_err(|_| FAILED)?
        };
        let data = if engine == "claude" {
            let response = &frame["response"];
            if frame["type"] != "control_response" || response["request_id"] != "quota" {
                continue;
            }
            if response["subtype"] != "success" {
                return Err(FAILED);
            }
            &response["response"]
        } else {
            if !initialized {
                if frame["id"] != 1 {
                    continue;
                }
                if !frame["error"].is_null() {
                    return Err(FAILED);
                }
                input.write_all(b"{\"method\":\"initialized\"}\n{\"id\":2,\"method\":\"account/rateLimits/read\"}\n").await.map_err(|_|FAILED)?;
                initialized = true;
                continue;
            }
            if frame["id"] != 2 {
                continue;
            }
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
            &frame["result"]
        };
        if !data.is_object() {
            return Err(FAILED);
        }
        return Ok(vendor::project(engine, data));
    }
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
        let key = match engine {
            "codex" => "CODEX_PATH",
            "claude" => "CLAUDE_CODE_EXECUTABLE",
            _ => return Err(FAILED),
        };
        let program = record["env"][key]
            .as_str()
            .map(String::from)
            .or_else(|| std::env::var(key).ok())
            .or_else(|| discovery::find(&[engine], &dirs).map(|p| p.0));
        let Some(program) = program else {
            return Ok(unavailable("CLI_UNAVAILABLE"));
        };
        let mut cmd = Command::new(program);
        if engine == "codex" {
            cmd.arg("app-server");
        } else {
            cmd.args([
                "-p",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--no-session-persistence",
                "--strict-mcp-config",
            ]);
        }
        cmd
    };
    let (mut process, guard) = connection::spawn(command, record, cwd, &dirs, false)?;
    let child = process.child()?;
    let result = timeout(Duration::from_secs(15), query(engine, child)).await;
    guard.shutdown(child).await;
    result.map_err(|_| FAILED)?
}
