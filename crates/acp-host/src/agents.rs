mod archive;
mod codefree;
mod codefree_models;
mod connection;
mod elicitation;
mod goal;
mod history;
mod identity;
pub use connection::doctor;
pub(crate) use connection::{
    Live, ReplayEvent, Restore, SessionEdit, SessionJob, SnapshotProbe,
    live::{OpenUrls, Prompt, PromptEvent, SessionState, WARM_SESSIONS, context_usage},
};
pub(crate) use elicitation::ChatQuestion;
pub(crate) use providers::private_directory;
pub(crate) use settings::{missing_prompt_model, save_fork_configuration, valid_change};
pub(crate) const EXTERNAL_WRITER: &str = "ACP_EXTERNAL_WRITER";
mod discovery;
mod install;
mod instructions;
mod native;
mod npm_progress;
mod preview;
mod providers;
mod quota;
mod records;
mod release;
mod repair;
mod retention;
mod settings;
mod snapshot;
use crate::transport::Host;
use codexly_service::valid_agent_engine;
use records::{read, registration};
pub(crate) use retention::runtime_lease;
use serde_json::{Value, json};
pub(crate) use snapshot::Observation;
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeSet, HashMap},
    fs, io,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tokio::{sync::Mutex, task::spawn_blocking};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const CURATED: [(&str, &[&str]); 4] = [
    ("codex", &["codex-acp", "codex"]),
    ("claude", &["claude-agent-acp", "claude-acp", "claude"]),
    ("acp-antigravity-acp", &["agy", "antigravity"]),
    ("acp-codefree-o", &["codefree-o-acp", "codefree-o"]),
];
const INSTALL_FAILED: &str = "ACP_AGENT_INSTALL_FAILED:安装 Agent 失败";
const FAILED: &str = "ACP_HOST_REQUEST_FAILED";
const LIST_FAILED: &str = "ACP_AGENT_INSTALL_FAILED:读取 ACP Agent 目录失败";
type Result<T> = std::result::Result<T, &'static str>;

fn metadata(engine: &str) -> Option<&'static Value> {
    if !CURATED.iter().any(|(id, _)| *id == engine) {
        return None;
    }
    static ENTRIES: OnceLock<Option<Vec<Value>>> = OnceLock::new();
    let entries = ENTRIES
        .get_or_init(|| {
            let mut entries: Vec<Value> =
                serde_json::from_str(include_str!("agents/registry-snapshot.json")).ok()?;
            let codefree: Value = serde_json::from_str(include_str!(
                "../../../packages/codefree-o-acp/package.json"
            ))
            .ok()?;
            entries.push(json!({
                "id":"codefree-o", "name":"CodeFree O", "version":codefree["version"],
                "description":"CodeFree O coding agent",
                "distribution":{"npx":{"package":format!("{}@{}",codefree["name"].as_str()?,codefree["version"].as_str()?)}}
            }));
            Some(entries)
        })
        .as_ref()?;
    let id = match engine {
        "codex" => "codex-acp",
        "claude" => "claude-acp",
        other => other.strip_prefix("acp-")?,
    };
    entries.iter().find(|v| v["id"] == id)
}

fn legacy_antigravity(record: &Value) -> bool {
    record["engine"] == "acp-antigravity-acp"
        && record["command"].as_str().is_some_and(|s| {
            let name = Path::new(s)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase();
            !matches!(
                name.as_str(),
                "agy" | "agy.exe" | "antigravity" | "antigravity.exe"
            )
        })
}

#[derive(Clone, Copy)]
enum Detection {
    Found,
    RegistrationFailed,
}

fn list(
    dir: &Path,
    selected: &release::Selected,
    detected: HashMap<&'static str, Detection>,
) -> io::Result<Value> {
    let mut extra = BTreeSet::new();
    match fs::read_dir(dir) {
        Ok(files) => {
            for file in files {
                let name = file?.file_name();
                if let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".json"))
                    && valid_agent_engine(id)
                    && metadata(id).is_none()
                {
                    extra.insert(id.to_owned());
                }
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    let mut rows = Vec::new();
    for engine in CURATED
        .iter()
        .map(|(id, _)| *id)
        .chain(extra.iter().map(String::as_str))
    {
        let record = release::active(read(dir, engine)?, selected.get(engine).map(AsRef::as_ref));
        let entry = metadata(engine);
        if entry.is_none() && record["removed"] == true {
            continue;
        }
        let keys: Vec<_> = record["env"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.keys())
            .collect();
        // 明确构造公开字段，禁止把凭据、托管目录元数据或内部自动启用标记带回客户端。
        let mut row = json!({"engine":engine,"name":record["name"].as_str().or_else(||entry?["name"].as_str()).unwrap_or(engine),
            "description":entry.and_then(|v|v["description"].as_str()).unwrap_or_default(),
            "installed":record["command"].is_string(),"enabled":record["enabled"]==true,
            "detected":detected.contains_key(engine),"environmentKeys":keys});
        if matches!(detected.get(engine), Some(Detection::RegistrationFailed)) {
            row["error"] = json!("自动准备 Agent 失败");
        }
        if let Some(entry) = entry {
            row["version"] = entry["version"].clone();
        }
        if record["command"].is_string() {
            row["command"] = record["command"].clone();
            row["args"] = record["args"].clone();
            if let Some(version) = record["managed"]["version"].as_str() {
                row["installedVersion"] = json!(version);
            }
        }
        if rows.len() >= 256 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        rows.push(row);
    }
    Ok(json!({"agents":rows}))
}

enum Change<'a> {
    Native(native::Update),
    Routes(Box<providers::Update>),
    Defaults {
        before: Value,
        patch: Value,
        cancel: CancellationToken,
    },
    InvalidateSnapshot,
    Snapshot(snapshot::Entry<'a>),
    Record(records::Change),
    Install(install::Mode<'a>, CancellationToken),
    Stage(String),
}

struct Operation {
    progress: Value,
    waiters: Vec<tokio::sync::oneshot::Sender<Result<()>>>,
}

pub struct Catalog {
    generations: tokio::sync::Semaphore,
    sessions: RefCell<Vec<(String, CancellationToken)>>,
    groups: RefCell<Vec<std::rc::Weak<connection::pool::Group>>>,
    dir: PathBuf,
    application: Option<PathBuf>,
    selected: std::sync::Arc<release::Selected>,
    scan: Mutex<bool>,
    checked: Cell<Option<usize>>,
    detected: RefCell<HashMap<&'static str, Detection>>,
    operations: RefCell<HashMap<String, Operation>>,
    setup: RefCell<HashMap<String, Value>>,
    foreground: RefCell<HashMap<String, std::rc::Weak<()>>>,
    snapshots: RefCell<HashMap<String, snapshot::Pending>>,
    login: codefree::Login,
    models: codefree_models::Models,
    imports: RefCell<HashMap<String, std::rc::Rc<Mutex<bool>>>>,
    attempts: RefCell<HashMap<String, std::sync::Weak<elicitation::Attempt>>>,
    restart: RefCell<BTreeSet<String>>,
    identity_locks: RefCell<HashMap<String, std::sync::Weak<tokio::sync::RwLock<()>>>>,
}

impl Catalog {
    pub fn new(dir: PathBuf, application: Option<PathBuf>) -> Self {
        Self {
            application,
            selected: std::sync::Arc::new(release::select(&dir)),
            dir,
            generations: tokio::sync::Semaphore::new(2),
            sessions: RefCell::default(),
            groups: RefCell::default(),
            scan: Mutex::new(false),
            checked: Cell::new(None),
            detected: RefCell::default(),
            operations: RefCell::default(),
            setup: RefCell::default(),
            foreground: RefCell::default(),
            snapshots: RefCell::default(),
            login: Default::default(),
            models: Default::default(),
            imports: RefCell::default(),
            attempts: Default::default(),
            restart: RefCell::default(),
            identity_locks: RefCell::default(),
        }
    }
    fn stop_sessions(&self, engine: &str) {
        // 账号或启动配置变更时，已无会话的暖进程也不能再接收请求。
        for group in self.groups.borrow().iter().filter_map(|g| g.upgrade()) {
            group.stop(engine);
        }
        for (id, stop) in self.sessions.borrow().iter() {
            if id == engine {
                stop.cancel();
            }
        }
    }

    pub fn progress(&self) -> Value {
        let mut value = json!({"operations":self.operations.borrow().values().map(|op|&op.progress).collect::<Vec<_>>()});
        if let Some(checked) = self.checked.get() {
            value["discovery"] = json!({"checked":checked,"total":CURATED.len()});
        }
        value
    }

    async fn write(&self, host: &Host, engine: &str, change: Change<'_>) -> Result<()> {
        // 对同一引擎重复点击安装，共用一次下载和同一个发布结果。
        if let Change::Install(install::Mode::Manual, token) = &change {
            let pending = self
                .operations
                .borrow_mut()
                .get_mut(engine)
                .filter(|op| op.progress["action"] == "install")
                .map(|op| {
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    op.waiters.push(tx);
                    rx
                });
            if let Some(reply) = pending {
                return tokio::select! {
                    _=token.cancelled()=>Err(INSTALL_FAILED),
                    result=reply=>result.unwrap_or(Err(INSTALL_FAILED)),
                };
            }
        }
        let action = match change {
            Change::Install(install::Mode::Manual, _) => Some(("install", "preparing")),
            Change::Install(..) => Some(("automatic", "preparing")),
            Change::Record(records::Change::Remove) => Some(("remove", "removing")),
            Change::Record(records::Change::Discover(_)) => Some(("automatic", "publishing")),
            _ => None,
        };
        if let Some((action, stage)) = action {
            let mut ops = self.operations.borrow_mut();
            if ops.contains_key(engine) {
                return Err(FAILED);
            }
            let name = metadata(engine)
                .and_then(|e| e["name"].as_str())
                .unwrap_or(engine);
            ops.insert(
                engine.into(),
                Operation{progress:json!({"engine":engine,"name":name,"action":action,"progress":{"stage":stage}}),waiters:Vec::new()},
            );
        }
        let result = self.locked_write(host, engine, change).await;
        if result.is_ok()
            && let Some(status) = self.detected.borrow_mut().get_mut(engine)
        {
            *status = Detection::Found;
        }
        if action.is_some()
            && let Some(op) = self.operations.borrow_mut().remove(engine)
        {
            for waiter in op.waiters {
                let _ = waiter.send(result);
            }
        }
        result
    }

    async fn locked_write(&self, host: &Host, engine: &str, change: Change<'_>) -> Result<()> {
        let target = match &change {
            Change::Routes(_) | Change::Defaults { .. } => providers::directory(&self.dir).await?,
            Change::Stage(base) => release::slot(&self.dir, engine, base)?,
            _ => self.dir.clone(),
        };
        let key = if let Change::Native(update) = &change {
            format!("native-config:{}", update.path.display())
        } else if matches!(change, Change::Routes(_) | Change::Defaults { .. }) {
            #[cfg(windows)]
            let target = dunce::simplified(&target);
            format!(
                "settings:{}",
                target.join(format!("{engine}.json")).display()
            )
        } else if let Change::Snapshot(entry) = &change {
            entry.kind.key(engine)
        } else if matches!(change, Change::InvalidateSnapshot) {
            format!("acp-settings-snapshot:{engine}")
        } else {
            format!("agents:{}", target.join(engine).display())
        };
        let owner = Self::claim(host, &key).await?.ok_or(FAILED)?;
        if matches!(
            change,
            Change::Record(records::Change::Remove | records::Change::Configure(..))
                | Change::Install(..)
        ) {
            self.stop_sessions(engine);
        }
        let result = match change {
            Change::Native(update) => spawn_blocking(move || update.commit())
                .await
                .unwrap_or(Err(FAILED)),
            Change::Defaults {
                before,
                patch,
                cancel,
            } => {
                let app = self.application.clone();
                let id = engine.to_owned();
                spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(FAILED);
                    }
                    settings::commit(&target, &id, app.as_deref(), before, patch)
                })
                .await
                .unwrap_or(Err(FAILED))
            }
            Change::Routes(update) => {
                let id = engine.to_owned();
                spawn_blocking(move || providers::commit(&target, &id, *update))
                    .await
                    .unwrap_or(Err(FAILED))
            }
            Change::Snapshot(entry) => self.publish_snapshot(engine, entry).await,
            Change::InvalidateSnapshot => self.invalidate_snapshot(engine).await,
            Change::Record(change) => {
                let id = engine.to_owned();
                let selected = self.selected.get(engine).cloned();
                spawn_blocking(move || {
                    records::apply(
                        &target,
                        &id,
                        change,
                        metadata(&id).is_some(),
                        selected.as_deref(),
                    )
                })
                .await
                .map_err(|_| FAILED)
                .and_then(|r| r.map_err(|_| FAILED))
            }
            Change::Install(mode, cancel) => self.install(engine, target, None, mode, cancel).await,
            Change::Stage(base) => {
                self.install(
                    engine,
                    target,
                    Some(base),
                    install::Mode::Manual,
                    CancellationToken::new(),
                )
                .await
            }
        };
        Self::release(host, &key, &owner).await?;
        result
    }

    pub(crate) async fn claim(host: &Host, key: &str) -> Result<Option<String>> {
        let previous = host
            .call("acp.storage.read", json!({"key":key}))
            .await
            .ok_or(FAILED)?;
        // 只在操作系统明确表示原 PID 不存在时接管。比较旧 owner，防止并发回收覆盖新锁。
        if !previous.is_null() {
            let pid = previous["pid"]
                .as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .filter(|n| *n > 0)
                .ok_or(FAILED)?;
            #[cfg(unix)]
            let missing = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None)
                == Err(nix::errno::Errno::ESRCH);
            #[cfg(windows)]
            let missing = windows_process_platform::process_missing(pid as u32);
            if !missing {
                return Ok(None);
            }
            if !previous["owner"].is_string() {
                return Err(FAILED);
            }
        }
        let owner = Uuid::new_v4().to_string();
        let claim = host.call("acp.storage.claim", json!({
            "key":key, "owner":owner, "pid":std::process::id(), "expectedOwner":previous["owner"]
        })).await;
        match claim {
            Some(Value::Bool(true)) => Ok(Some(owner)),
            Some(Value::Bool(false)) => {
                // 锁表满也会拒绝插入。确认有其他持有者后，读取方才能依赖对方的缓存保护。
                let current = host
                    .call("acp.storage.read", json!({"key":key}))
                    .await
                    .ok_or(FAILED)?;
                current["owner"].as_str().map(|_| None).ok_or(FAILED)
            }
            _ => {
                Self::release(host, key, &owner).await?;
                Err(FAILED)
            }
        }
    }

    pub(crate) async fn release(host: &Host, key: &str, owner: &str) -> Result<()> {
        // 即使领取报错也按本次 token 清理，不能误删其他宿主的锁。
        let released = host
            .call("acp.storage.release", json!({"key":key,"owner":owner}))
            .await;
        if released != Some(Value::Bool(true)) {
            return Err(FAILED);
        }
        Ok(())
    }

    pub(crate) fn history_dir(&self) -> Option<PathBuf> {
        Some(self.dir.parent()?.join("history"))
    }

    pub async fn request(
        &self,
        host: &Host,
        method: &str,
        p: &Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let error = match method {
            "agents.install" => {
                let engine = p["engine"]
                    .as_str()
                    .filter(|id| metadata(id).is_some())
                    .ok_or("ACP_AGENT_INSTALL_FAILED:仅支持安装精选 Agent")?;
                self.write(host, engine, Change::Install(install::Mode::Manual, cancel))
                    .await
                    .map_err(|e| if e == FAILED { INSTALL_FAILED } else { e })?;
                "ACP_AGENT_INSTALL_FAILED:安装操作已完成，但刷新 Agent 目录失败"
            }
            "agents.configure" => {
                let input = &p["registration"];
                if !registration(input, false) {
                    return Err(FAILED);
                }
                let engine = input["engine"].as_str().ok_or(FAILED)?;
                let mut input = input.clone();
                let mut verified = None;
                if input["enabled"] == true {
                    let mut stored = self.stored(engine).await?;
                    let current = release::active(
                        stored.clone(),
                        self.selected.get(engine).map(AsRef::as_ref),
                    );
                    if input["command"] == current["command"]
                        && input["args"] == current["args"]
                        && input.get("env").is_none_or(|env| env == &current["env"])
                    {
                        let launch = self
                            .launch_record(host, engine, &mut stored, &cancel)
                            .await?;
                        if launch["command"] != current["command"]
                            || launch["args"] != current["args"]
                        {
                            input["command"] = launch["command"].clone();
                            input["args"] = launch["args"].clone();
                            input["env"] = stored["env"].clone();
                        }
                        if current["enabled"] != true {
                            self.setup
                                .borrow_mut()
                                .insert(engine.to_owned(), stored.clone());
                        }
                        if !self.connected(host, &launch, &cancel).await? {
                            return Err(FAILED);
                        }
                        verified = Some(stored);
                    }
                }
                self.write(
                    host,
                    engine,
                    Change::Record(records::Change::Configure(input, verified)),
                )
                .await?;
                self.setup.borrow_mut().remove(engine);
                FAILED
            }
            "agents.remove" => {
                let engine = p["engine"]
                    .as_str()
                    .filter(|s| valid_agent_engine(s))
                    .ok_or(FAILED)?;
                self.write(host, engine, Change::Record(records::Change::Remove))
                    .await?;
                self.setup.borrow_mut().remove(engine);
                FAILED
            }
            _ => {
                if p["refresh"] == true || p["cached"] != true {
                    self.discover(host, p["refresh"] == true, cancel).await?;
                }
                LIST_FAILED
            }
        };
        let dir = self.dir.clone();
        let detected = self.detected.borrow().clone();
        let selected = self.selected.clone();
        spawn_blocking(move || list(&dir, &selected, detected))
            .await
            .map_err(|_| error)?
            .map_err(|_| error)
    }
}

#[test]
fn curated_npm_packages_pin_the_catalog_version() {
    for engine in ["codex", "claude", "acp-codefree-o"] {
        let entry = metadata(engine).unwrap();
        let package = entry["distribution"]["npx"]["package"].as_str().unwrap();
        assert_eq!(package.rsplit_once('@').unwrap().1, entry["version"]);
    }
}
