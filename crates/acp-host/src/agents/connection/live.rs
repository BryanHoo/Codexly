use super::*;
use std::rc::Rc;
use tokio::sync::{mpsc, oneshot};

pub(crate) const SESSION_LIMIT: usize = 8;

// 只保留当前会话每类通知的最新值。命令和时间可能先于 resume 响应到达，读取后仍需保留。
#[derive(Default)]
pub(in crate::agents) struct Updates {
    pub config: Option<Value>,
    pub output: Option<mpsc::Sender<Value>>,
    commands: Option<Value>,
    updated_at: Option<Value>,
}

impl Updates {
    pub(super) fn notify(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some("config_option_update") => self.config = Some(update.clone()),
            // 已收到完整选项时，旧版模式不能覆盖尚未消费的快照。
            Some("current_mode_update")
                if !self
                    .config
                    .as_ref()
                    .is_some_and(|v| v["sessionUpdate"] == "config_option_update") =>
            {
                self.config = Some(update.clone())
            }
            Some("available_commands_update") => {
                if let Some(list) = preview::project_commands(&update["availableCommands"]) {
                    self.commands = Some(list);
                }
            }
            Some("session_info_update") => {
                // 应用标题由用户或应用生成，原生标题不参与同步。显式 null 表示清空时间。
                if let Some(value) = update.get("updatedAt") {
                    if value.is_null() {
                        self.updated_at = Some(Value::Null);
                    } else if let Some(text) = value.as_str() {
                        let units: Vec<_> = text.encode_utf16().take(16384).collect();
                        self.updated_at = Some(Value::String(String::from_utf16_lossy(&units)));
                    }
                }
            }
            _ => {}
        }
    }

    pub(in crate::agents) fn snapshot(&self, options: Value) -> Result<Value> {
        let mut state = json!({});
        state["configOptions"] = options;
        state["availableCommands"] = self.commands.clone().unwrap_or_else(|| json!([]));
        if let Some(time) = &self.updated_at {
            state["updatedAt"] = time.clone();
        }
        if serde_json::to_vec(&state).map_err(|_| FAILED)?.len() > 256 * 1024 {
            return Err(FAILED);
        }
        Ok(state)
    }
}

pub(in crate::agents) type SharedUpdates = std::sync::Arc<std::sync::Mutex<Updates>>;

pub(in crate::agents) struct Request {
    pub prompt: Option<(String, mpsc::Sender<Value>)>,
    pub change: Option<Value>,
    pub include_state: bool,
    pub reply: oneshot::Sender<Result<Value>>,
}

#[derive(PartialEq)]
pub(super) struct Binding {
    pub engine: String,
    pub id: String,
    pub cwd: PathBuf,
    pub record: Value,
    pub saved: Value,
}

pub(crate) struct Live {
    binding: Rc<Binding>,
    pub(super) confirmed: Option<Value>,
    requests: mpsc::Sender<Request>,
    stop: CancellationToken,
    done: oneshot::Receiver<()>,
}

pub(crate) struct SessionJob {
    binding: Rc<Binding>,
    configuration: Option<Value>,
    dir: PathBuf,
    requests: mpsc::Receiver<Request>,
    stop: CancellationToken,
    done: oneshot::Sender<()>,
}

impl Live {
    pub(super) fn matches(&self, binding: &Binding, confirmed: &Option<Value>) -> bool {
        !self.stop.is_cancelled()
            && self.binding.as_ref() == binding
            && &self.confirmed == confirmed
    }

    pub(super) fn start(
        host: &Host,
        binding: Binding,
        confirmed: &Option<Value>,
        dir: PathBuf,
    ) -> Option<Self> {
        let mut sessions = host.agents.sessions.borrow_mut();
        sessions.retain(|(_, token)| !token.is_cancelled());
        // 每个保留任务独占进程，达到上限后仍可走短连接，不阻塞其他视图。
        if sessions.len() >= SESSION_LIMIT {
            return None;
        }
        let binding = Rc::new(binding);
        let stop = CancellationToken::new();
        let (tx, requests) = mpsc::channel(1);
        let (done, rx) = oneshot::channel();
        host.sessions
            .try_send(SessionJob {
                binding: binding.clone(),
                configuration: confirmed
                    .as_ref()
                    .and_then(|v| v.get("configuration"))
                    .cloned(),
                dir,
                requests,
                stop: stop.clone(),
                done,
            })
            .ok()?;
        sessions.push((binding.engine.clone(), stop.clone()));
        Some(Self {
            binding,
            confirmed: confirmed.clone(),
            requests: tx,
            stop,
            done: rx,
        })
    }

    pub(super) async fn request(
        &self,
        change: Option<&Value>,
        include_state: bool,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let (reply, rx) = oneshot::channel();
        self.requests
            .try_send(Request {
                prompt: None,
                change: change.cloned(),
                include_state,
                reply,
            })
            .map_err(|_| FAILED)?;
        tokio::select! {
            biased;
            _=cancel.cancelled()=>{ self.stop.cancel(); Err(FAILED) },
            result=rx=>result.map_err(|_|FAILED)?,
        }
    }

    pub(crate) async fn prompt(&self, text: String, output: mpsc::Sender<Value>) -> Result<Value> {
        let (reply, rx) = oneshot::channel();
        self.requests
            .try_send(Request {
                prompt: Some((text, output)),
                change: None,
                include_state: false,
                reply,
            })
            .map_err(|_| FAILED)?;
        rx.await.map_err(|_| FAILED)?
    }

    pub(crate) async fn prepare_prompt(
        &mut self,
        host: &Host,
        key: &str,
        task: &Value,
        options: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let base = host.agents.dir.parent().ok_or(FAILED)?;
        let saved = settings::save_configuration(
            host,
            base,
            key,
            task,
            self.confirmed.clone(),
            settings::Save::Prompt(options),
            cancel,
        )
        .await?;
        self.confirmed = Some(saved);
        Ok(())
    }

    pub(crate) async fn close(slot: &mut Option<Self>) {
        if let Some(live) = slot.take() {
            // 先关命令通道，等待 session/close 和进程回收，最后才能交还缓存租约。
            drop(live.requests);
            let _ = live.done.await;
        }
    }
}

impl SessionJob {
    pub(crate) async fn run(self) {
        let _finished = self.stop.clone().drop_guard();
        let binding = &self.binding;
        let mut replayable = true;
        let action = Action::Resume(
            settings::Resume {
                id: &binding.id,
                cwd: &binding.cwd,
                frozen: None,
                values: self.configuration.as_ref(),
                change: None,
                updates: Default::default(),
                include_state: false,
                commands: Some(self.requests),
            },
            &mut replayable,
        );
        tokio::select! {
            biased;
            _=self.stop.cancelled()=>(),
            _=probe(&binding.engine,&binding.record,&binding.cwd,action,&binding.saved)=>(),
        }
        if !replayable {
            crate::task::update_policy(self.dir, false).await;
        }
        let _ = self.done.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_state_replaces_commands_clears_time_and_limits_total_bytes() {
        let mut updates = Updates::default();
        updates
            .notify(&json!({"sessionUpdate":"session_info_update","updatedAt":"🙂".repeat(8193)}));
        let state = updates.snapshot(json!([])).unwrap();
        assert_eq!(state["updatedAt"], "🙂".repeat(8192));
        updates.notify(&json!({"sessionUpdate":"session_info_update","updatedAt":null}));
        updates.notify(&json!({"sessionUpdate":"available_commands_update","availableCommands":[{"name":"review","description":"test"}]}));
        let options = json!([{"id":"model","name":"x".repeat(256 * 1024 - 100)}]);
        assert!(updates.snapshot(options.clone()).is_err());
        updates
            .notify(&json!({"sessionUpdate":"available_commands_update","availableCommands":[]}));
        let state = updates.snapshot(options).unwrap();
        assert_eq!(state.get("updatedAt"), Some(&Value::Null));
        assert_eq!(state["availableCommands"], json!([]));
    }
}
