//! 内置命令直接调用原生接口，普通文本与 $skill 交给 Codex 解析。
use super::*;
use crate::agents::settings::app_server::list;

pub(super) enum Command {
    Prompt,
    Turn(String),
    Done,
}

async fn reply(output: &mpsc::Sender<PromptEvent>, text: &str) -> Result<Command> {
    let update = codex::items::message("agent_message_chunk", &Uuid::new_v4().to_string(), text);
    output
        .send(PromptEvent::Update(update))
        .await
        .map_err(|_| FAILED)?;
    Ok(Command::Done)
}

impl Thread<'_> {
    async fn compact(&mut self) -> Result<Command> {
        // 压缩只回复空对象。等待本线程的 started 取得真实回合编号，供中断和完成确认使用。
        if self.autonomous.is_some() || self.updates.lock().map_err(|_| FAILED)?.goal.active() {
            return Err(FAILED);
        }
        self.server
            .client
            .request("thread/compact/start", json!({"threadId":self.inbox.id}))
            .await?;
        let started = async {
            while let Some(frame) = self.inbox.events.recv().await {
                let msg = &frame.message;
                if msg["method"] == "turn/started" && msg["params"]["threadId"] == self.inbox.id {
                    return Ok(Command::Turn(id(&msg["params"]["turn"]["id"])?.to_owned()));
                }
                self.idle(msg).await?;
            }
            Err(FAILED)
        };
        timeout(Duration::from_secs(30), started)
            .await
            .map_err(|_| FAILED)?
    }

    pub(super) async fn command(&mut self, prompt: &Prompt) -> Result<Command> {
        if !prompt.command {
            return Ok(Command::Prompt);
        }
        let text = prompt.blocks[0]["text"].as_str().ok_or(FAILED)?.trim();
        let mut split = text.splitn(2, char::is_whitespace);
        let name = split.next().ok_or(FAILED)?.to_ascii_lowercase();
        let arg = split.next().unwrap_or_default().trim();
        let thread = &self.inbox.id;
        let client = &self.server.client;
        let output = &prompt.output;
        match name.as_str() {
            "/goal" => match arg.to_ascii_lowercase().as_str() {
                action @ ("pause" | "resume" | "clear") => {
                    self.goal(action, None).await?;
                }
                "" => {
                    let state = self.snapshot(true)?;
                    let current = state["goal"]["objective"]
                        .as_str()
                        .unwrap_or("使用 /goal 目标内容 设置持续目标。");
                    return reply(output, current).await;
                }
                _ => {
                    self.goal("resume", Some(arg)).await?;
                }
            },
            "/review" | "/review-branch" | "/review-commit" => {
                let target = match (name.as_str(), arg) {
                    ("/review", "") => json!({"type":"uncommittedChanges"}),
                    ("/review", instructions) => {
                        json!({"type":"custom","instructions":instructions})
                    }
                    (_, "") => return reply(output, "请提供基准分支名或提交 SHA。").await,
                    ("/review-branch", branch) => json!({"type":"baseBranch","branch":branch}),
                    (_, sha) => json!({"type":"commit","sha":sha,"title":null}),
                };
                let r = client
                    .request(
                        "review/start",
                        json!({"threadId":thread,"delivery":"inline","target":target}),
                    )
                    .await?;
                if r["reviewThreadId"] != *thread {
                    return Err(FAILED);
                }
                return Ok(Command::Turn(id(&r["turn"]["id"])?.to_owned()));
            }
            "/mcp" => {
                match arg {
                    "reconnect" => {
                        client
                            .request("config/mcpServer/reload", Value::Null)
                            .await?;
                    }
                    "" => (),
                    _ => {
                        return reply(
                            output,
                            "使用 /mcp 查看服务，或使用 /mcp reconnect 重新连接。",
                        )
                        .await;
                    }
                }
                let servers = list(
                    client,
                    "mcpServerStatus/list",
                    json!({"threadId":thread,"limit":20,"detail":"toolsAndAuthOnly"}),
                )
                .await?;
                let lines = servers
                    .iter()
                    .filter_map(|server| {
                        let name = server["name"].as_str()?;
                        let auth = server["authStatus"].as_str()?;
                        Some(format!("- {name} · {auth}"))
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                return reply(
                    output,
                    if lines.is_empty() {
                        "未配置 MCP 服务。"
                    } else {
                        &lines
                    },
                )
                .await;
            }
            "/rename" if !arg.is_empty() => {
                client
                    .request("thread/name/set", json!({"threadId":thread,"name":arg}))
                    .await?;
            }
            "/compact" | "/plan" | "/skills" | "/status" | "/logout" if !arg.is_empty() => {
                return reply(output, "此命令不接受参数。").await;
            }
            "/compact" => return self.compact().await,
            "/plan" => {
                let values = self.state.values()?;
                let mode = if values["collaboration_mode"] == "plan" {
                    "default"
                } else {
                    "plan"
                };
                self.configure(Some(json!({"collaboration_mode":mode})), false)
                    .await?;
            }
            "/skills" => {
                let state = self.snapshot(true)?;
                let lines = state["availableCommands"]
                    .as_array()
                    .ok_or(FAILED)?
                    .iter()
                    .filter_map(|cmd| {
                        let name = cmd["name"].as_str()?;
                        if !name.starts_with('$') {
                            return None;
                        }
                        let description = cmd["description"].as_str()?;
                        Some(format!("- `{name}` {description}"))
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                return reply(
                    output,
                    if lines.is_empty() {
                        "未配置技能。"
                    } else {
                        &lines
                    },
                )
                .await;
            }
            "/status" => {
                let values = self.state.values()?;
                let model = values["model"].as_str().ok_or(FAILED)?;
                let mode = values["mode"].as_str().ok_or(FAILED)?;
                let used = self
                    .updates
                    .lock()
                    .map_err(|_| FAILED)?
                    .state
                    .usage
                    .lock()
                    .map_err(|_| FAILED)?["usedTokens"]
                    .as_u64()
                    .unwrap_or(0);
                return reply(
                    output,
                    &format!("模型 {model} · 权限 {mode} · 已用 {used} tokens\n\n线程 {thread}"),
                )
                .await;
            }
            "/logout" => {
                client.request("account/logout", Value::Null).await?;
                return reply(output, "已退出 Codex 账号。").await;
            }
            _ => return Ok(Command::Prompt),
        }
        Ok(Command::Done)
    }
}
