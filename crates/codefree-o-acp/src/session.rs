use crate::*;
use agent_client_protocol::v1::schema::{ListSessionsRequest, McpServer};
use reqwest::Method;
use std::{collections::HashSet, sync::Weak};

pub struct Session {
    pub id: String,
    pub cwd: PathBuf,
    pub private: bool,
    pub server: Arc<Server>,
    pub catalog: Arc<Catalog>,
    pub options: Vec<Value>,
    pub approval: watch::Sender<String>,
    pub command_query: Option<tokio_util::sync::DropGuard>,
}

type Cache = Mutex<Option<(Instant, Vec<Value>)>>;

pub enum Directory {
    Active(Weak<Catalog>),
    Disposing(CancellationToken),
}

pub struct Catalog {
    options: Cache,
    commands: Cache,
    warmed: tokio::sync::OnceCell<()>,
    _idle: tokio_util::sync::DropGuard,
}

impl Server {
    pub async fn catalog(self: &Arc<Self>, cwd: &Path) -> Arc<Catalog> {
        loop {
            let mut dirs = self.catalogs.lock().await;
            match dirs.get(cwd) {
                Some(Directory::Disposing(done)) => {
                    // 同目录重开必须等原生回收完成，其他项目不等待这次 HTTP 请求。
                    let done = done.clone();
                    drop(dirs);
                    done.cancelled().await;
                    continue;
                }
                Some(Directory::Active(weak)) if let Some(live) = weak.upgrade() => return live,
                _ => (),
            }
            // 初始化、会话、回合、MCP 预热与命令查询都持有同一个目录引用。
            // 最后一个引用释放后才计时，失败或取消的初始化也会走相同路径。
            let idle = CancellationToken::new();
            let catalog = Arc::new(Catalog {
                options: Mutex::default(),
                commands: Mutex::default(),
                warmed: tokio::sync::OnceCell::new(),
                _idle: idle.clone().drop_guard(),
            });
            let generation = Arc::downgrade(&catalog);
            dirs.insert(cwd.to_owned(), Directory::Active(generation.clone()));
            let server = Arc::downgrade(self);
            let path = cwd.to_owned();
            tokio::spawn(async move {
                idle.cancelled().await;
                tokio::time::sleep(Duration::from_secs(3)).await;
                // 定时器不能延长私有 MCP 进程或已被替换的服务的生命周期。
                if let Some(server) = server.upgrade() {
                    server.dispose(path, generation).await;
                }
            });
            return catalog;
        }
    }

    async fn dispose(&self, cwd: PathBuf, generation: Weak<Catalog>) {
        let mut dirs = self.catalogs.lock().await;
        // 宽限期内重新打开过目录时，旧定时器不能释放新一代会话的工具。
        if !matches!(dirs.get(&cwd), Some(Directory::Active(current)) if current.ptr_eq(&generation))
        {
            return;
        }
        if self.version != "1.13.0" {
            dirs.remove(&cwd);
            return;
        }
        let done = CancellationToken::new();
        dirs.insert(cwd.clone(), Directory::Disposing(done.clone()));
        drop(dirs);
        let _done = done.drop_guard();
        let result = timeout(
            Duration::from_secs(8),
            self.post("/instance/dispose", &cwd, &json!({})),
        )
        .await;
        if !matches!(result, Ok(Ok(Value::Bool(true)))) {
            // 不得为单个目录终止仍有其他会话的服务。进程退出时宿主还会回收整棵进程树。
            eprintln!("CodeFree O 未确认工作目录已释放");
        }
        self.catalogs.lock().await.remove(&cwd);
    }
}

impl Catalog {
    // 缓存和在途请求按 serve 与工作目录隔离，空模型目录和失败都允许立即重试。
    pub async fn options(&self, server: &Server, cwd: &Path) -> Result<Vec<Value>> {
        let mut cache = self.options.lock().await;
        if let Some((at, opts)) = &*cache
            && at.elapsed() < Duration::from_secs(60)
        {
            return Ok(opts.clone());
        }
        let opts = config::load(server, cwd).await?;
        if opts.iter().any(|o| o["id"] == "model") {
            *cache = Some((Instant::now(), opts.clone()));
        }
        Ok(opts)
    }

    pub async fn commands(&self, server: &Server, cwd: &Path) -> Result<Vec<Value>> {
        let mut cache = self.commands.lock().await;
        if let Some((at, commands)) = &*cache
            && at.elapsed() < Duration::from_secs(60)
        {
            return Ok(commands.clone());
        }
        let mut commands = vec![
            json!({"name":"usage","description":"查询账号的周额度和 5 小时剩余额度"}),
            json!({"name":"compact","description":"压缩当前会话上下文"}),
        ];
        let response = timeout(Duration::from_secs(20), server.get("/command", cwd))
            .await
            .map_err(|_| failure("CodeFree O 命令读取超时"))??;
        for c in array(&response) {
            let name = string(&c["name"])?;
            if matches!(name, "usage" | "compact") {
                continue;
            }
            let mut command =
                json!({"name":name,"description":c["description"].as_str().unwrap_or(name)});
            let hints = array(&c["hints"]);
            if !hints.is_empty() {
                command["input"] =
                    json!({"hint":hints.iter().map(text).collect::<Vec<_>>().join(" ")});
            }
            commands.push(command);
        }
        *cache = Some((Instant::now(), commands.clone()));
        Ok(commands)
    }
}

pub fn normalize(path: &Path) -> PathBuf {
    let mut clean = PathBuf::new();
    for part in path.components() {
        if part == std::path::Component::ParentDir {
            clean.pop();
        } else {
            clean.push(part);
        }
    }
    clean
}

const ROOTS: &str = "codexly.acp.additionalDirectories";

fn directory_patch(cwd: &Path, roots: &[PathBuf], record: &Value) -> Result<Value> {
    if !cwd.is_absolute()
        || roots
            .iter()
            .any(|p| !p.is_absolute() || p.to_string_lossy().contains(['*', '?']))
    {
        return Err(Error::invalid_params());
    }
    let mut next = vec![];
    let cwd = normalize(cwd);
    for root in roots {
        let root = normalize(root);
        if root != cwd && !next.contains(&root) {
            next.push(root);
        }
    }
    let old: Vec<_> = array(&record["metadata"][ROOTS])
        .iter()
        .filter_map(Value::as_str)
        .map(PathBuf::from)
        .collect();
    if old == next {
        return Ok(json!({}));
    }
    let rule = |path: &PathBuf| json!({"permission":"external_directory","pattern":path.join("*"),"action":"allow"});
    // 每个旧授权只移除一条完全匹配的规则，保留用户规则的顺序与其他元数据。
    let mut prior = array(&record["permission"]).to_vec();
    for root in &old {
        let owned = rule(root);
        if let Some(i) = prior.iter().position(|r| r == &owned) {
            prior.remove(i);
        }
    }
    let mut metadata = record["metadata"].clone();
    if (!metadata.is_null() && !metadata.is_object())
        || (!record["permission"].is_null() && !record["permission"].is_array())
    {
        return Err(Error::internal_error());
    }
    metadata[ROOTS] = json!(next);
    let permission: Vec<_> = next.iter().map(rule).chain(prior).collect();
    Ok(json!({"metadata":metadata,"permission":permission}))
}

async fn realpath(cwd: &Path) -> Result<PathBuf> {
    let path = tokio::fs::canonicalize(cwd)
        .await
        .map_err(|_| failure("CodeFree O 工作目录不可用"))?;
    #[cfg(windows)]
    let path = dunce::simplified(&path).to_owned();
    Ok(path)
}

async fn attach_mcp(server: &Server, cwd: &Path, entries: Vec<McpServer>) -> Result<()> {
    let mut names = HashSet::new();
    for entry in entries {
        let (name, config) = match entry {
            McpServer::Http(http) => {
                let headers: Value = http
                    .headers
                    .into_iter()
                    .map(|h| (h.name, Value::String(h.value)))
                    .collect();
                (
                    http.name,
                    json!({"type":"remote","url":http.url,"headers":headers}),
                )
            }
            McpServer::Stdio(local) => {
                let env: Value = local
                    .env
                    .into_iter()
                    .map(|v| (v.name, Value::String(v.value)))
                    .collect();
                let mut command = local.args;
                command.insert(0, local.command.to_string_lossy().into_owned());
                (
                    local.name,
                    json!({"type":"local","command":command,"environment":env,"cwd":cwd}),
                )
            }
            _ => return Err(Error::invalid_params()),
        };
        if !names.insert(name.clone()) {
            return Err(Error::invalid_params());
        }
        let status = server
            .post("/mcp", cwd, &json!({"name":name,"config":config}))
            .await?;
        if status[&name]["status"] != "connected" {
            return Err(failure("CodeFree O 未连接请求的 MCP 服务"));
        }
    }
    Ok(())
}

#[derive(PartialEq)]
pub enum Open {
    New,
    Resume(String),
    Load(String),
    Fork(String),
}

impl State {
    pub async fn list(&self, p: ListSessionsRequest) -> Result<Value> {
        let cwd = match p.cwd {
            Some(path) => realpath(&path).await?,
            None => PathBuf::new(),
        };
        let page = self.server().list(&cwd, p.cursor.as_deref()).await?;
        let mut sessions = vec![];
        for s in page["data"].as_array().ok_or_else(Error::internal_error)? {
            let mut item =
                json!({"sessionId":s["id"],"cwd":s["location"]["directory"],"title":s["title"]});
            if let Some(t) = timestamp(&s["time"]["updated"]) {
                item["updatedAt"] = json!(t);
            }
            if s["parentID"].is_string() {
                item["_meta"] = json!({"parentID":s["parentID"]});
            }
            sessions.push(item);
        }
        Ok(json!({"sessions":sessions,"nextCursor":page["cursor"]["next"]}))
    }

    pub async fn bind(
        self: &Arc<Self>,
        cx: &Connection,
        kind: Open,
        cwd: PathBuf,
        roots: Vec<PathBuf>,
        mcp: Vec<McpServer>,
    ) -> Result<Value> {
        let (record, cwd, server, catalog, options, private) =
            timeout(Duration::from_secs(20), async {
                let grants = directory_patch(&cwd, &roots, &Value::Null)?;
                let mut server = self.server();
                let mut cwd = realpath(&cwd).await?;
                let mut lookup = None;
                let mut record = Value::Null;
                if let Open::Resume(id) | Open::Fork(id) | Open::Load(id) = &kind {
                    if self.turns.lock().await.contains_key(id) {
                        return Err(failure("CodeFree O 会话正在执行"));
                    }
                    lookup = Some(server.catalog(&cwd).await);
                    record = server.get(&session_path(id)?, &cwd).await?;
                    if record["id"] != *id {
                        return Err(Error::invalid_params());
                    }
                    let directory = realpath(Path::new(string(&record["directory"])?)).await?;
                    // 除原目录外，仅允许同一非 global 项目的工作树恢复或分支。
                    if directory != cwd {
                        let project = text(&record["projectID"]);
                        if matches!(project, "" | "global")
                            || server.get("/project/current", &cwd).await?["id"] != project
                        {
                            return Err(failure("CodeFree O 会话不属于请求的工作目录"));
                        }
                        cwd = directory;
                    }
                }
                let private = !mcp.is_empty();
                if private {
                    server = Server::start(&cwd, false).await?;
                    attach_mcp(&server, &cwd, mcp).await?;
                }
                let catalog = server.catalog(&cwd).await;
                drop(lookup);
                if !private && !catalog.warmed.initialized() {
                    let (backend, cache, path) = (server.clone(), catalog.clone(), cwd.clone());
                    cx.spawn(async move {
                        let _ = cache
                            .warmed
                            .get_or_try_init(|| async {
                                timeout(Duration::from_secs(12), backend.get("/mcp", &path))
                                    .await
                                    .map_err(|_| Error::internal_error())??;
                                Ok::<_, Error>(())
                            })
                            .await;
                        Ok(())
                    })?;
                }
                let options = catalog.options(&server, &cwd).await?;
                if kind == Open::New {
                    record = server.post("/session", &cwd, &grants).await?;
                } else {
                    if let Open::Fork(id) = &kind {
                        record = server
                            .post(&format!("{}/fork", session_path(id)?), &cwd, &json!({}))
                            .await?;
                    }
                    let patch = directory_patch(&cwd, &roots, &record)?;
                    if patch != json!({}) {
                        server
                            .request(
                                Method::PATCH,
                                &session_path(string(&record["id"])?)?,
                                &cwd,
                                Some(&patch),
                            )
                            .await?;
                    }
                }
                Ok((record, cwd, server, catalog, options, private))
            })
            .await
            .map_err(|_| failure("CodeFree O 会话初始化超时，请检查会话和 MCP 服务状态"))??;
        let id = string(&record["id"])?.to_owned();
        let cancelled = CancellationToken::new();
        let mut session = Session {
            id: id.clone(),
            cwd: cwd.clone(),
            server: server.clone(),
            private,
            catalog: catalog.clone(),
            options,
            approval: watch::Sender::new(String::new()),
            command_query: Some(cancelled.clone().drop_guard()),
        };
        session.restore(&record);
        let response = json!({"sessionId":id,"configOptions":session.options});
        if matches!(kind, Open::Load(_)) {
            let history = server
                .get(&format!("{}/message", session_path(&id)?), &cwd)
                .await?;
            let subagents = self.caps.lock().await.subagents;
            let mut children = None;
            let mut output = output::Output::new(cx, &id, &cwd);
            for msg in history.as_array().ok_or_else(Error::internal_error)? {
                for part in array(&msg["parts"]) {
                    output.part(part, msg["info"]["role"] == "user")?;
                    if subagents
                        && msg["info"]["role"] == "assistant"
                        && let Some(child) = subagent::task_id(&id, part)
                    {
                        subagent::replay(cx, &session, &mut children, part, child).await?;
                    }
                }
                tokio::task::yield_now().await;
            }
        }
        self.sessions
            .lock()
            .await
            .insert(id.clone(), Arc::new(Mutex::new(session)));
        // 慢查询不能持有会话。关闭、重新绑定或刷新服务时，随会话内的守卫一起取消查询并释放旧服务。
        let client = cx.clone();
        cx.spawn(async move {
            let commands = tokio::select! {
                biased;
                _ = cancelled.cancelled() => return Ok(()),
                result = catalog.commands(&server, &cwd) => result,
            };
            if let Ok(commands) = commands {
                notify(
                    &client,
                    &id,
                    json!({
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": commands,
                    }),
                )?;
            }
            Ok(())
        })?;
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_revokes_directories_owned_by_this_adapter() {
        let cwd = std::env::current_dir().unwrap();
        let extra = cwd.join("extra");
        let initial =
            directory_patch(&cwd, &[cwd.clone(), extra.clone(), extra], &Value::Null).unwrap();
        assert_eq!(array(&initial["permission"]).len(), 1);
        let deny = json!({"permission":"external_directory","pattern":"*","action":"deny"});
        let mut saved = initial;
        saved["metadata"]["custom"] = json!(true);
        saved["permission"]
            .as_array_mut()
            .unwrap()
            .push(deny.clone());
        assert_eq!(
            directory_patch(&cwd, &[], &saved).unwrap(),
            json!({"metadata":{"custom":true, (ROOTS):[]},"permission":[deny]})
        );
        assert!(directory_patch(&cwd, &[cwd.join("extra*")], &Value::Null).is_err());
        assert!(directory_patch(&cwd, &[PathBuf::from("relative")], &Value::Null).is_err());
    }
}
