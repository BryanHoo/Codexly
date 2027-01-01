use super::*;
use sha2::{Digest, Sha256};
use tokio::{sync::watch, time::Duration};

const LIMIT: usize = 2 * 1024 * 1024;
pub(super) struct Pending {
    result: watch::Sender<Option<Result<Value>>>,
    stop: CancellationToken,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Settings,
    Config,
}

impl Kind {
    pub(super) fn key(self, engine: &str) -> String {
        let prefix = match self {
            Self::Settings => "acp-settings-snapshot",
            Self::Config => "acp-config-cache",
        };
        format!("{prefix}:{engine}")
    }
    fn directory(self) -> &'static str {
        match self {
            Self::Settings => "settings-cache",
            Self::Config => "config-cache",
        }
    }
    fn field(self) -> &'static str {
        match self {
            Self::Settings => "snapshot",
            Self::Config => "preview",
        }
    }
    fn cached(self, dir: &Path, id: &str, key: &str) -> Value {
        let Some(mut entry) = records::read_limited(dir, id, LIMIT).ok().flatten() else {
            return Value::Null;
        };
        let page = &entry[self.field()];
        if entry["version"] == 1
            && page.is_object()
            && (self == Self::Config || page["profile"]["engine"] == id)
            && digest(serde_json::to_vec(&(key, page))).is_ok_and(|hash| entry["binding"] == hash)
        {
            let mut page = entry[self.field()].take();
            // 先用原始内容验证绑定，再清理旧宿主误写的空字段，保留其余字段供协议校验。
            if self == Self::Settings
                && let Some(profile) = page["profile"].as_object_mut()
                && profile.get("providers").is_some_and(Value::is_null)
            {
                profile.shift_remove("providers");
            }
            return page;
        }
        Value::Null
    }
}

pub(super) struct Entry<'a> {
    pub kind: Kind,
    task: Option<Observation>,
    binding: String,
    page: &'a mut Value,
    cancel: CancellationToken,
}

pub(crate) struct Observation {
    engine: String,
    binding: String,
    model: Option<Value>,
    defaults: Option<Value>,
}

pub(super) struct Observer {
    engine: String,
    binding: String,
    tx: tokio::sync::mpsc::Sender<Observation>,
    last: Option<Value>,
}

fn config_page(options: &[Value]) -> Value {
    let values: Value = options
        .iter()
        .filter_map(|o| Some((o["id"].as_str()?.to_owned(), o["currentValue"].clone())))
        .collect();
    json!({"configOptions":options,"values":values})
}

impl Observer {
    pub(super) fn new(host: &Host, engine: &str, binding: String) -> Option<Self> {
        // CodeFree 按工作目录解析相对配置，项目能力不能写进隔离工作区的全局快照。
        (engine != codefree::ENGINE).then(|| Self {
            engine: engine.to_owned(),
            binding,
            tx: host.observations.clone(),
            last: None,
        })
    }

    pub(super) fn observe(&mut self, options: &[Value], defaults: bool) {
        if options.is_empty() {
            return;
        }
        let model = preview::model(options);
        if !defaults && (model.is_none() || model == self.last) {
            return;
        }
        let defaults = defaults.then(|| config_page(options));
        // 旁路写入不能阻塞协议流。队列满时允许下一次相同公告重试。
        if self
            .tx
            .try_send(Observation {
                engine: self.engine.clone(),
                binding: self.binding.clone(),
                model: model.clone(),
                defaults,
            })
            .is_ok()
        {
            self.last = model;
        }
    }
}

fn digest(bytes: serde_json::Result<Vec<u8>>) -> Result<String> {
    let bytes = bytes.map_err(|_| FAILED)?;
    Ok(codexly_service::encoding::encode_lower_hex(Sha256::digest(
        bytes,
    )))
}

fn stamp(path: &Path) -> Value {
    let Ok(info) = fs::metadata(path) else {
        return json!([path.to_string_lossy()]);
    };
    #[cfg(unix)]
    let inode = std::os::unix::fs::MetadataExt::ino(&info);
    #[cfg(not(unix))]
    let inode = info
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
    let modified = info
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
    json!([path.to_string_lossy(), inode, modified, info.len()])
}

fn codefree_account(dir: &Path) -> Value {
    // 冷启动可能轮换令牌。只绑定稳定的账号和服务身份，旧版或损坏的文件退回文件指纹。
    if let Ok(Some(v)) = records::read_limited(dir, "codefree", 16384)
        && v["version"].is_number()
        && v["baseUrlSnapshot"].is_string()
        && ["userId", "encryptedRefreshCfToken"]
            .iter()
            .all(|key| v[*key].as_str().is_some_and(|s| !s.is_empty()))
    {
        return json!([
            dir.to_string_lossy(),
            v["version"],
            v["userId"],
            v["baseUrlSnapshot"]
        ]);
    }
    stamp(&dir.join("codefree.json"))
}

// 进程只绑定启动环境。会话、发送前校验和预览缓存还必须绑定工作目录与项目配置。
#[derive(Clone, PartialEq)]
pub(super) struct Revision {
    pub key: String,
    pub process: Option<String>,
}

fn project_stamp(cwd: &Path, path: &Path) -> Value {
    let file = cwd.join(path);
    // CLI 首次启动会给工作目录配置补写 $schema。仅对可安全读取和解析的项目文件
    // 忽略该编辑器提示，保留其余字段及顺序。自定义相对路径仍使用原有文件指纹。
    if path.components().count() == 1 {
        match native::read(&file) {
            Ok(None) => return json!([file.to_string_lossy()]),
            Ok(Some(text))
                if let Ok(Value::Object(mut config)) = codefree_models::parse_config(&text) =>
            {
                if config.get("$schema").and_then(Value::as_str)
                    == Some("https://opencode.ai/config.json")
                {
                    config.shift_remove("$schema");
                }
                return Value::Array(vec![json!(file.to_string_lossy()), Value::Object(config)]);
            }
            _ => (),
        }
    }
    stamp(&file)
}

fn binding(cwd: &Path, engine: &str, record: &Value, saved: &Value) -> Result<Revision> {
    let var = |key| native::variable(record, key);
    let home = || {
        var("OPENCODE_TEST_HOME")
            .or_else(|| var("HOME"))
            .map(PathBuf::from)
            .or_else(std::env::home_dir)
            .ok_or(FAILED)
    };
    let command = record["command"].as_str().ok_or(FAILED)?;
    let mut paths = vec![PathBuf::from(command)];
    if !paths[0].is_absolute() {
        let dirs = std::env::split_paths(&var("PATH").unwrap_or_default()).collect::<Vec<_>>();
        if let Some((path, _)) = discovery::find(&[command], &dirs) {
            paths[0] = path.into();
        }
    }
    if let Some(arg) = record["args"][0]
        .as_str()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        paths.push(arg);
    }
    let mut account = Value::Null;
    let mut env = Vec::new();
    let mut project = Vec::new();
    match engine {
        "codex" => {
            env.push(Some("app-server".to_owned()));
            let config = native::path(record)?;
            paths.extend([config.with_file_name("auth.json"), config]);
            paths.extend(var("CODEX_PATH").map(PathBuf::from));
            env.extend(
                ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"]
                    .iter()
                    .map(|key| var(key)),
            );
        }
        codefree::ENGINE => {
            let base = codefree_models::home(record)?;
            account = codefree_account(&base.join(".local/share"));
            for path in codefree_models::configs(record, &base) {
                if path.is_absolute() {
                    paths.push(path);
                } else {
                    project.push(project_stamp(cwd, &path));
                }
            }
            if let Some(cli) = var("CODEFREE_O_PATH") {
                paths.push(cli.into());
            } else if record["args"].as_array().is_some_and(Vec::is_empty) {
                let dirs =
                    std::env::split_paths(&var("PATH").unwrap_or_default()).collect::<Vec<_>>();
                if let Some((path, _)) = discovery::find(&["codefree-o"], &dirs) {
                    paths.push(path.into());
                }
            }
            env.push(var("OPENCODE_CONFIG_CONTENT"));
        }
        "acp-gemini" | "acp-qwen-code" => {
            let dir = if engine == "acp-gemini" {
                var("GEMINI_CLI_HOME")
                    .map(PathBuf::from)
                    .unwrap_or(home()?)
                    .join(".gemini")
            } else {
                var("QWEN_HOME")
                    .map(PathBuf::from)
                    .unwrap_or(home()?.join(".qwen"))
            };
            paths.extend(["settings.json", "oauth_creds.json", ".env"].map(|name| dir.join(name)));
        }
        "acp-github-copilot-cli" => {
            let dir = var("COPILOT_HOME")
                .map(PathBuf::from)
                .unwrap_or(home()?.join(".copilot"));
            paths.extend([dir.join("config.json"), dir.join("hosts.json")]);
        }
        _ => (),
    }
    let files = paths
        .iter()
        .map(|path| stamp(&cwd.join(path)))
        .collect::<Vec<_>>();
    // 仅持久化摘要，启动环境、旧偏好和供应商请求头不能进入快照。
    let key = digest(serde_json::to_vec(&(record, saved, files, account, env)))?;
    if engine == codefree::ENGINE {
        Ok(Revision {
            key: digest(serde_json::to_vec(&(&key, cwd.to_string_lossy(), project)))?,
            process: Some(key),
        })
    } else {
        Ok(Revision { key, process: None })
    }
}

impl Catalog {
    pub(crate) async fn learn(
        &self,
        host: &Host,
        mut rx: tokio::sync::mpsc::Receiver<Observation>,
    ) {
        while let Some(task) = rx.recv().await {
            let engine = task.engine.clone();
            let mut page = Value::Null;
            let entry = Entry {
                kind: Kind::Config,
                binding: task.binding.clone(),
                page: &mut page,
                cancel: CancellationToken::new(),
                task: Some(task),
            };
            let _ = self
                .locked_write(host, &engine, Change::Snapshot(entry))
                .await;
        }
    }

    async fn snapshot_source(&self, engine: &str, kind: Kind) -> Result<(Value, Value, String)> {
        // 相对 OPENCODE_CONFIG 路径由启动目录解析。读缓存、探测和锁内复核必须使用同一工作区。
        let workspace = if engine == codefree::ENGINE && kind == Kind::Config {
            Some(
                self.dir
                    .parent()
                    .ok_or(FAILED)?
                    .join(kind.directory())
                    .join("workspace"),
            )
        } else {
            None
        };
        self.source(engine, workspace.as_deref(), kind)
            .await
            .map(|(stored, saved, revision)| (stored, saved, revision.key))
            .map_err(|_| FAILED)
    }

    pub(super) async fn source_at(
        &self,
        engine: &str,
        workspace: Option<&Path>,
    ) -> Result<(Value, Value, Revision)> {
        self.source(engine, workspace, Kind::Config).await
    }

    async fn source(
        &self,
        engine: &str,
        workspace: Option<&Path>,
        kind: Kind,
    ) -> Result<(Value, Value, Revision)> {
        let dir = self.dir.clone();
        let app = self.application.clone();
        let selected = self.selected.get(engine).cloned();
        let workspace = workspace.map(Path::to_owned);
        let paths = if engine == "codex" {
            discovery::directories().await
        } else {
            Default::default()
        };
        let id = engine.to_owned();
        spawn_blocking(move || {
            let cwd = dir.parent().ok_or(FAILED)?;
            let stored = read(&dir, &id).map_err(|_| FAILED)?;
            // 只有连接表单可读取待配置状态。模型预览和实际会话仍要求已启用。
            let setup = kind == Kind::Settings && stored["setupPending"] == true;
            if stored["enabled"] != true && !setup {
                return Err(FAILED);
            }
            let mut active = release::active(stored.clone(), selected.as_deref());
            if setup {
                // 首次确认后只改变开关，快照沿用启用后的绑定，避免重开设置时再次握手。
                active = records::complete_setup(active);
            }
            let saved = settings::read(&cwd.join("settings"), &id, app.as_deref())?;
            let launch_dir = workspace.as_deref().unwrap_or(cwd);
            if id == codefree::ENGINE
                && workspace.is_some()
                && !codefree_models::home(&active)?
                    .join(".local/share/codefree.json")
                    .is_file()
            {
                return Err(codefree::AUTH_REQUIRED);
            }
            let active = if id == "codex" {
                repair::prepare(&dir.join("runtimes/codex"), active.clone(), &paths)?
                    .unwrap_or(active)
            } else {
                active
            };
            let key = binding(launch_dir, &id, &active, &saved)?;
            Ok((stored, saved, key))
        })
        .await
        .map_err(|_| FAILED)?
    }

    pub(super) async fn read_snapshot(&self, engine: &str, kind: Kind) -> Result<Value> {
        let dir = self.dir.parent().ok_or(FAILED)?.join(kind.directory());
        let id = engine.to_owned();
        let Ok((stored, _, key)) = self.snapshot_source(engine, kind).await else {
            return Ok(Value::Null);
        };
        let mut page = spawn_blocking(move || {
            let mut page = kind.cached(&dir, &id, &key);
            // 首次配置后可能还没有独立预览。只复用相同绑定下已连接的全局选项，
            // 不从任务恢复权限或模式，也不把身份字段带入聊天菜单。
            if kind == Kind::Config && page["configOptions"].as_array().is_none_or(Vec::is_empty) {
                let settings = Kind::Settings.cached(
                    &dir.with_file_name(Kind::Settings.directory()),
                    &id,
                    &key,
                );
                if connection::has_connection(&settings["profile"])
                    && let Some(options) = settings["defaults"]["configOptions"]
                        .as_array()
                        .filter(|o| !o.is_empty())
                {
                    let mut fallback = config_page(options);
                    if let Some(models) = page.get_mut("modelOptions") {
                        fallback["modelOptions"] = models.take();
                    }
                    return fallback;
                }
            }
            page
        })
        .await
        .map_err(|_| FAILED)?;
        // 旧宿主可能缓存了无密钥网关的模型。复核本机凭据，保留可修复的地址，
        // 但不把这些选项交给设置页或新聊天。手改文件导致快照失效时不启动 Agent。
        if engine != "codex" || (kind == Kind::Config && page.is_null()) {
            return Ok(page);
        }
        let record = release::active(stored, self.selected.get(engine).map(AsRef::as_ref));
        let Some(route) = native::connection(&record).await else {
            return Ok(page);
        };
        if kind == Kind::Config {
            return Ok(if route["hasCredentials"] == true {
                page
            } else {
                Value::Null
            });
        }
        if page["profile"]["connection"] != route {
            return Ok(
                json!({"profile":{"engine":engine,"protocolVersion":1,"authMethods":[],"connection":route}}),
            );
        }
        if !connection::has_connection(&page["profile"]) {
            page.as_object_mut().ok_or(FAILED)?.shift_remove("defaults");
        }
        Ok(page)
    }

    // 同一引擎可同时启动多个任务。最后一个前台操作离开后，才允许重新启动独立探测。
    pub(crate) fn foreground(&self, engine: &str) -> std::rc::Rc<()> {
        self.cancel_config_probe(engine);
        let mut active = self.foreground.borrow_mut();
        active.retain(|_, entry| entry.strong_count() > 0);
        let entry = active.entry(engine.to_owned()).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let guard = std::rc::Rc::new(());
            *entry = std::rc::Rc::downgrade(&guard);
            guard
        })
    }

    pub(super) fn cancel_config_probe(&self, engine: &str) {
        if let Some(pending) = self.snapshots.borrow().get(&Kind::Config.key(engine)) {
            pending.stop.cancel();
        }
    }

    pub(super) async fn snapshot(
        &self,
        host: &Host,
        engine: &str,
        method: &str,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let kind = match method {
            "settings.snapshot.read" => return self.read_snapshot(engine, Kind::Settings).await,
            "settings.cache.read" => return self.read_snapshot(engine, Kind::Config).await,
            "settings.cache.refresh"
                if self
                    .foreground
                    .borrow()
                    .get(engine)
                    .is_some_and(|entry| entry.strong_count() > 0) =>
            {
                return self.read_snapshot(engine, Kind::Config).await;
            }
            "settings.cache.refresh" => Kind::Config,
            "settings.snapshot.refresh" => {
                self.cancel_config_probe(engine);
                Kind::Settings
            }
            _ => return Err(FAILED),
        };
        let key = kind.key(engine);
        let pending = self
            .snapshots
            .borrow()
            .get(&key)
            .map(|p| p.result.subscribe());
        if let Some(mut rx) = pending {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(FAILED),
                result = rx.changed() => result.map_err(|_| FAILED)?,
            }
            return rx.borrow().clone().ok_or(FAILED)?;
        }
        let tx = watch::channel(None).0;
        let token = CancellationToken::new();
        self.snapshots.borrow_mut().insert(
            key.clone(),
            Pending {
                result: tx.clone(),
                stop: token.clone(),
            },
        );
        // 首个请求驱动共享探测，最后一个观察者离开或超时时通知探测停止。
        // 修复和缓存发布可能已领取存储锁，取消后仍须驱动它们完成释放。
        // CodeFree O 的本地服务冷启动最多等 12 秒，随后还要读取模型和模式（最多 8 秒）。
        // 前台任务仍可立即取消探测，不必等到超时。
        let budget = match kind {
            Kind::Config if engine == codefree::ENGINE => 20,
            Kind::Config => 8,
            Kind::Settings => 38,
        };
        let work = self.refresh_snapshot(host, engine, kind, &token);
        tokio::pin!(work);
        let abandoned = async {
            cancel.cancelled().await;
            tx.closed().await
        };
        let result = tokio::select! {
            biased;
            _ = tokio::time::timeout(Duration::from_secs(budget), abandoned) => {
                token.cancel();
                let _ = work.await;
                Err(FAILED)
            }
            result = &mut work => result,
        };
        // 草稿缓存允许沿用上次有效结果，设置页刷新错误则必须传给调用方。
        let result = if kind == Kind::Config && result.is_err() {
            self.read_snapshot(engine, kind).await
        } else {
            result
        };
        self.snapshots.borrow_mut().remove(&key);
        if tx.receiver_count() > 0 {
            let _ = tx.send(Some(result.clone()));
        }
        if cancel.is_cancelled() {
            Err(FAILED)
        } else {
            result
        }
    }

    async fn refresh_snapshot(
        &self,
        host: &Host,
        engine: &str,
        kind: Kind,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let _guard = self.identity_lock(engine, cancel).await?;
        let mut stored = self.stored(engine).await?;
        let setup = kind == Kind::Settings && stored["setupPending"] == true;
        if (stored["enabled"] != true && !setup) || cancel.is_cancelled() {
            return Err(FAILED);
        }
        let record = self
            .launch_record(host, engine, &mut stored, cancel)
            .await?;
        if kind == Kind::Config
            && engine == "codex"
            && native::connection(&record)
                .await
                .is_some_and(|route| route["hasCredentials"] != true)
        {
            return Ok(Value::Null);
        }
        let probe = async {
            let (current, saved, key) = self.snapshot_source(engine, kind).await?;
            if stored != current {
                return Err(FAILED);
            }
            let base = self.dir.parent().ok_or(FAILED)?;
            let page = match kind {
                Kind::Settings => connection::snapshot(host, record, saved).await?,
                Kind::Config => {
                    let cwd = preview::workspace(base).await?;
                    let params = json!({"values":{},"includeCommands":true});
                    connection::preview(host, &cwd, engine, &record, &cwd, &saved, &params).await?
                }
            };
            if self.snapshot_source(engine, kind).await?.2 != key {
                return Err(FAILED);
            }
            Ok((key, page))
        };
        let (binding, mut page) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(FAILED),
            result = probe => result?,
        };
        // 模型探测失败时保留上一次完整快照，未连接的身份仍按原规则落盘。
        let incomplete = kind == Kind::Settings
            && engine == "codex"
            && page.get("defaults").is_none()
            && connection::has_connection(&page["profile"]);
        if !incomplete && page["profile"]["providerRestoreFailed"] != true {
            // 缓存写入失败不影响实时结果。领取存储锁后必须完成释放，不能直接丢弃写入 future。
            let entry = Entry {
                task: None,
                binding,
                kind,
                page: &mut page,
                cancel: cancel.clone(),
            };
            let _ = self
                .locked_write(host, engine, Change::Snapshot(entry))
                .await;
        }
        if cancel.is_cancelled() {
            return Err(FAILED);
        }
        Ok(page)
    }

    pub(super) async fn publish_snapshot(&self, engine: &str, entry: Entry<'_>) -> Result<()> {
        let Entry {
            task,
            kind,
            binding,
            page,
            cancel,
        } = entry;
        if cancel.is_cancelled() || self.snapshot_source(engine, kind).await?.2 != binding {
            return Err(FAILED);
        }
        let dir = self.dir.parent().ok_or(FAILED)?.join(kind.directory());
        let id = engine.to_owned();
        let mut next = page.clone();
        *page = spawn_blocking(move || {
            if fs::symlink_metadata(&dir).is_ok_and(|m| !m.is_dir()) {
                return Err(FAILED);
            }
            let previous = kind.cached(&dir, &id, &binding);
            if kind == Kind::Config {
                if let Some(task) = task {
                    // 从锁内重读的快照合并，避免并发任务覆盖其他模型和独立探测得到的命令。
                    next = if previous.is_null() {
                        json!({"configOptions":[],"values":{}})
                    } else {
                        previous.clone()
                    };
                    if let Some(defaults) = task.defaults
                        && next["configOptions"].as_array().is_some_and(Vec::is_empty)
                    {
                        next = defaults;
                    }
                    preview::merge(&mut next, &previous, task.model)?;
                } else {
                    preview::merge(&mut next, &previous, None)?;
                }
            }
            if previous != next {
                let key = digest(serde_json::to_vec(&(binding, &next)))?;
                let mut value = json!({"version":1,"binding":key});
                value[kind.field()] = next;
                if cancel.is_cancelled() {
                    return Err(FAILED);
                }
                providers::publish_limited(&dir, &id, &value, LIMIT)?;
                return Ok(value[kind.field()].take());
            }
            Ok(next)
        })
        .await
        .map_err(|_| FAILED)??;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_native_profile_drops_legacy_null_providers_after_binding_check() {
        let root = tempfile::tempdir().unwrap();
        let page = json!({"profile":{"engine":"codex","providers":null}});
        let binding = digest(serde_json::to_vec(&("key", &page))).unwrap();
        let entry = json!({"version":1,"binding":binding,"snapshot":page});
        fs::write(root.path().join("codex.json"), entry.to_string()).unwrap();
        assert!(
            Kind::Settings
                .cached(root.path(), "codex", "other")
                .is_null()
        );
        assert_eq!(
            Kind::Settings.cached(root.path(), "codex", "key"),
            json!({"profile":{"engine":"codex"}})
        );
    }

    #[test]
    fn snapshot_codefree_rotation_preserves_only_same_account_binding() {
        let root = tempfile::tempdir().unwrap();
        let revision = |user: &str, token: &str| {
            let credentials = json!({"version":1,"userId":user,"baseUrlSnapshot":"fixture","encryptedRefreshCfToken":token});
            fs::write(root.path().join("codefree.json"), credentials.to_string()).unwrap();
            codefree_account(root.path())
        };
        let original = revision("one", "secret");
        assert_eq!(original, revision("one", "rotated-secret"));
        assert_ne!(original, revision("two", "rotated-secret"));
        assert!(!original.to_string().contains("secret"));
    }
}
