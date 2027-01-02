//! 直连配置属于本机 daemon，不进入项目库、偏好、通用写入回执或可同步的目录事件。
mod proxy;
use super::*;
use axum::{http::Method, middleware::Next, routing::any};
use serde::Serialize;
use std::{collections::HashSet, net::SocketAddrV4, path::Path, time::Duration};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub const TARGET: &str = "x-codexly-target";
const FILE: &str = ".connections-v1.json";
const MAX_BYTES: usize = 1024 * 1024;

#[derive(Default)]
pub struct Connections {
    identity: OnceCell<HeaderValue>,
    entries: OnceCell<Mutex<List>>,
    client: OnceCell<reqwest::Client>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    id: Uuid,
    name: String,
    address: SocketAddrV4,
    enabled: bool,
    target: Uuid,
    session: String,
    #[serde(skip)]
    stop: CancellationToken,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    revision: Uuid,
    data: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    revision: Uuid,
    change: Change,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Change {
    Add {
        name: String,
        address: String,
        code: String,
    },
    Edit {
        id: Uuid,
        name: String,
        address: String,
        code: Option<String>,
    },
    Enable {
        id: Uuid,
        enabled: bool,
    },
    Remove {
        id: Uuid,
    },
    Order {
        ids: Vec<Uuid>,
    },
}

pub fn local(config: &Config) -> bool {
    config.host.is_loopback() && !config.remote_files() && config.workspace_roots.is_empty()
}

pub fn routes(state: &App) -> Router<App> {
    // LAN/代理入口没有下游路由。即使两个服务相互添加，转发也只能进入对方的配对入口。
    if !local(&state.config) {
        return Router::new();
    }
    Router::new()
        .route(
            "/v1/connections",
            get(list)
                .patch(update)
                .layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/v1/connections/{id}/v1/{*path}", any(proxy::forward))
        .route_layer(middleware::from_fn_with_state(state.clone(), guard))
}

async fn guard(
    State(state): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let write = !matches!(*req.method(), Method::GET | Method::HEAD);
    if !web_access::trusted_local(&state, peer, req.headers(), write) {
        return error(StatusCode::FORBIDDEN, "ACCESS_DENIED", "Access denied");
    }
    next.run(req).await
}

fn storage_error() -> Response {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "IO_FAILED",
        "Cannot access server connections",
    )
}

pub fn identity_changed() -> Response {
    error(
        StatusCode::CONFLICT,
        "CONNECTION_IDENTITY_CHANGED",
        "Server identity changed",
    )
}

fn conflict() -> Response {
    error(
        StatusCode::CONFLICT,
        "CONNECTION_CONFLICT",
        "Server connections changed",
    )
}

fn read(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Ok(meta) if meta.is_file() && meta.len() <= MAX_BYTES as u64 => {
            std::fs::read(path).map(Some)
        }
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

pub async fn identity(state: &Server) -> Result<HeaderValue, Response> {
    state
        .connections
        .identity
        .get_or_try_init(|| async {
            let path = state.config.application_directory.join(".server-id-v1");
            // 一个数据目录只有一个 daemon 持有所有权。身份与端口、密码和连接列表的生命周期无关。
            tokio::task::spawn_blocking(move || {
                let value = match read(&path).ok()? {
                    Some(bytes) => Uuid::try_parse_ascii(&bytes).ok()?.to_string(),
                    None => {
                        let value = Uuid::new_v4().to_string();
                        autostart::write(&path, value.as_bytes()).ok()?;
                        value
                    }
                };
                HeaderValue::from_str(&value).ok()
            })
            .await
            .ok()
            .flatten()
            .ok_or_else(storage_error)
        })
        .await
        .cloned()
}

fn valid_address(addr: &SocketAddrV4) -> bool {
    addr.port() > 0 && (addr.ip().is_private() || addr.ip().is_loopback())
}

fn address(input: &str) -> Option<SocketAddrV4> {
    let input = input.trim();
    let input = input.strip_prefix("http://").unwrap_or(input);
    let input = input.strip_suffix('/').unwrap_or(input);
    let (ip, port) = input.split_once(':')?;
    let ip = if ip == "localhost" { "127.0.0.1" } else { ip };
    Some(SocketAddrV4::new(ip.parse().ok()?, port.parse().ok()?)).filter(valid_address)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.chars().count() <= 64 && !name.contains(char::is_control)
}

fn valid_session(session: &str) -> bool {
    session.len() == 64 && session.bytes().all(|c| c.is_ascii_hexdigit())
}

async fn entries(state: &Server) -> Result<&Mutex<List>, Response> {
    state
        .connections
        .entries
        .get_or_try_init(|| async {
            let path = state.config.application_directory.join(FILE);
            tokio::task::spawn_blocking(move || {
                let Some(bytes) = read(&path).ok()? else {
                    return Some(Mutex::new(List {
                        revision: Uuid::new_v4(),
                        data: vec![],
                    }));
                };
                let list: List = serde_json::from_slice(&bytes).ok()?;
                let mut ids = HashSet::new();
                let mut targets = HashSet::new();
                list.data
                    .iter()
                    .all(|e| {
                        valid_address(&e.address)
                            && valid_name(&e.name)
                            && valid_session(&e.session)
                            && ids.insert(e.id)
                            && targets.insert(e.target)
                    })
                    .then(|| Mutex::new(list))
            })
            .await
            .ok()
            .flatten()
            .ok_or_else(storage_error)
        })
        .await
}

impl List {
    fn public(&self) -> Json<Value> {
        // 仅按白名单构造响应，禁止直接序列化带配对会话的存储结构。
        let data: Vec<_> = self.data.iter().map(|e| json!({
            "id":e.id, "name":e.name, "enabled":e.enabled, "address":format!("http://{}",e.address)
        })).collect();
        Json(json!({"revision":self.revision,"data":data}))
    }

    async fn apply(&mut self, state: &Server, change: Change) -> Result<Option<Entry>, Response> {
        let mut retired = None;
        match change {
            Change::Add {
                name,
                address,
                code,
            } => {
                let name = name.trim().to_owned();
                if !valid_name(&name) {
                    return Err(invalid());
                }
                let address = self.check_address(&address, None)?;
                let (target, session) = proxy::pair(state, self, address, &code, None).await?;
                self.data.push(Entry {
                    id: Uuid::new_v4(),
                    name,
                    address,
                    enabled: true,
                    target,
                    session,
                    stop: Default::default(),
                });
            }
            Change::Edit {
                id,
                name,
                address,
                code,
            } => {
                let name = name.trim().to_owned();
                if !valid_name(&name) {
                    return Err(invalid());
                }
                let index = self.index(id)?;
                let address = self.check_address(&address, Some(id))?;
                if let Some(code) = code {
                    let target = self.data[index].target;
                    let (_, session) =
                        proxy::pair(state, self, address, &code, Some(target)).await?;
                    let entry = &mut self.data[index];
                    retired = Some(entry.clone());
                    entry.session = session;
                    entry.address = address;
                    entry.enabled = true;
                    entry.stop = Default::default();
                } else if address != self.data[index].address {
                    return Err(invalid());
                }
                self.data[index].name = name;
            }
            Change::Enable { id, enabled } => {
                let index = self.index(id)?;
                let entry = &mut self.data[index];
                if entry.enabled != enabled {
                    retired = Some(entry.clone());
                    entry.stop = Default::default();
                    entry.enabled = enabled;
                }
            }
            Change::Remove { id } => {
                let index = self.index(id)?;
                retired = Some(self.data.remove(index));
            }
            Change::Order { ids } => {
                if ids.len() != self.data.len() {
                    return Err(invalid());
                }
                let mut ordered = Vec::with_capacity(ids.len());
                for id in ids {
                    let index = self.index(id).map_err(|_| invalid())?;
                    ordered.push(self.data.swap_remove(index));
                }
                self.data = ordered;
            }
        }
        Ok(retired)
    }

    fn index(&self, id: Uuid) -> Result<usize, Response> {
        self.data
            .iter()
            .position(|e| e.id == id)
            .ok_or_else(missing)
    }

    fn check_address(&self, input: &str, id: Option<Uuid>) -> Result<SocketAddrV4, Response> {
        let addr = address(input).ok_or_else(invalid)?;
        if self
            .data
            .iter()
            .any(|e| e.address == addr && Some(e.id) != id)
        {
            return Err(proxy::duplicate());
        }
        Ok(addr)
    }

    async fn save(&self, path: PathBuf) -> Result<(), Response> {
        let bytes = serde_json::to_vec(self).map_err(|_| storage_error())?;
        if bytes.len() > MAX_BYTES {
            return Err(invalid());
        }
        tokio::task::spawn_blocking(move || autostart::write(&path, &bytes).is_ok())
            .await
            .ok()
            .filter(|ok| *ok)
            .map(|_| ())
            .ok_or_else(storage_error)
    }
}

async fn list(State(state): State<App>) -> Result<Json<Value>, Response> {
    Ok(entries(&state).await?.lock().await.public())
}

async fn update(
    State(state): State<App>,
    body: Result<Json<Update>, JsonRejection>,
) -> Result<Json<Value>, Response> {
    let Ok(Json(update)) = body else {
        return Err(invalid());
    };
    let Some(lease) = state.activity.enter() else {
        return Err(storage_error());
    };
    // 浏览器关闭也要让原子替换和内存切换一起结束。密钥不会交给通用幂等回执或诊断。
    tokio::spawn(async move {
        let _lease = lease;
        let entries = entries(&state).await?;
        let mut next = entries.lock().await.clone();
        if update.revision != next.revision {
            return Err(conflict());
        }
        // 配对可能耗时，期间不持锁、不阻塞已连接服务器。写入前再核对其他窗口的修改。
        let paired = match &update.change {
            Change::Add { .. } => Some(next.data.len()),
            Change::Edit {
                id, code: Some(_), ..
            } => Some(next.index(*id)?),
            _ => None,
        };
        let retired = next.apply(&state, update.change).await?;
        next.revision = Uuid::new_v4();
        let mut current = entries.lock().await;
        let saved = if update.revision == current.revision {
            next.save(state.config.application_directory.join(FILE))
                .await
        } else {
            Err(conflict())
        };
        if let Err(err) = saved {
            // 并发修改或落盘失败时，撤销本次新签发的会话，不能误撤销仍在使用的旧连接。
            if let Some(index) = paired {
                proxy::logout(&state, next.data.swap_remove(index));
            }
            return Err(err);
        }
        *current = next;
        if let Some(entry) = retired {
            entry.stop.cancel();
            if !current
                .data
                .iter()
                .any(|e| e.id == entry.id && e.session == entry.session)
            {
                proxy::logout(&state, entry);
            }
        }
        let _ = state.events.send(json!({"type":"connections.changed"}));
        Ok(current.public())
    })
    .await
    .map_err(|_| storage_error())?
}
