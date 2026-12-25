use super::*;
use agent_client_protocol::{
    Agent,
    v1::{
        ConnectionTo,
        schema::{DisableProviderRequest, ListProvidersRequest, SetProviderRequest},
    },
};
use codexly_service::atomic_file;
use std::io::Write;

fn id(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
}

fn valid_config(v: &Value) -> bool {
    id(&v["providerId"])
        && id(&v["apiType"])
        && v["baseUrl"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 16384)
        && v.as_object().is_some_and(|m| {
            m.keys()
                .all(|k| matches!(k.as_str(), "providerId" | "apiType" | "baseUrl" | "headers"))
        })
        && v.get("headers").is_none_or(|h| {
            h.as_object().is_some_and(|m| {
                m.len() <= 128
                    && m.values().all(|x| {
                        x.as_str()
                            .is_some_and(|s| s.encode_utf16().count() <= 16384)
                    })
            })
        })
}

fn validate_endpoint(v: &Value) -> Result<()> {
    let raw = v["baseUrl"].as_str().ok_or(FAILED)?;
    let url = reqwest::Url::parse(raw).map_err(|_| FAILED)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || raw.chars().any(char::is_control)
    {
        return Err(FAILED);
    }
    if let Some(headers) = v["headers"].as_object() {
        for (key, value) in headers {
            reqwest::header::HeaderName::from_bytes(key.as_bytes()).map_err(|_| FAILED)?;
            reqwest::header::HeaderValue::from_str(value.as_str().ok_or(FAILED)?)
                .map_err(|_| FAILED)?;
        }
    }
    Ok(())
}

// 原生路由由 CLI 维护。旧应用副本不得重新下发，也不能用于补齐新请求的凭据。
pub(super) fn native(engine: &str, key: &str, protocol: Option<&str>) -> bool {
    engine == "codex"
        || (engine == "claude"
            && matches!(key, "main" | "anthropic")
            && matches!(protocol, None | Some("anthropic" | "bedrock" | "vertex")))
}

fn configs(saved: &Value) -> impl Iterator<Item = &Value> {
    saved["providers"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
}

fn disabled(saved: &Value) -> &[Value] {
    saved["disabledProviders"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

pub(super) fn connection(engine: &str, saved: &Value) -> Option<Value> {
    let entry = configs(saved).find(|v| {
        !native(
            engine,
            v["providerId"].as_str().unwrap_or_default(),
            v["apiType"].as_str(),
        ) && !disabled(saved).contains(&v["providerId"])
    })?;
    let credentials = entry["headers"].as_object().is_some_and(|h| {
        h.keys().any(|k| {
            matches!(
                k.to_ascii_lowercase().as_str(),
                "authorization" | "x-api-key" | "api-key"
            )
        })
    });
    Some(
        json!({"source":"application","providerId":entry["providerId"],"baseUrl":entry["baseUrl"],"apiType":entry["apiType"],"hasCredentials":credentials}),
    )
}

pub(crate) fn values(v: &Value) -> bool {
    v.as_object().is_some_and(|m| {
        m.iter().all(|(k, x)| {
            !k.is_empty()
                && k.encode_utf16().count() <= 256
                && (x.is_boolean()
                    || x.as_str()
                        .is_some_and(|s| s.encode_utf16().count() <= 16384))
        })
    })
}

pub(super) fn read(dir: &Path, engine: &str) -> Result<Value> {
    let Some(v) = records::read_json(dir, engine).map_err(|_| FAILED)? else {
        return Ok(json!({"version":1,"configured":false,"values":{}}));
    };
    validate_stored(&v)?;
    Ok(v)
}

pub(super) fn validate_stored(v: &Value) -> Result<()> {
    // 复用 TS 设置格式，损坏的默认值和迁移记录也不能被一次路由写入掩盖。
    let mut seen = BTreeSet::new();
    if v["version"] != 1
        || !v["configured"].is_boolean()
        || !values(&v["values"])
        || v.get("retainedValues").is_some_and(|x| !values(x))
        || v.get("legacy").is_some_and(|x| !x.is_object())
        || v.get("legacyPolicy").is_some_and(|x| x != "preserve")
        || v.get("nativeProvider").is_some_and(|n| {
            !n["apiType"].is_string()
                || !n["fingerprint"].is_string()
                || n.get("baseUrl").is_some_and(|url| !url.is_string())
        })
        || v.get("migration").is_some_and(|m| {
            m["format"] != "acp-settings-migration"
                || m["version"] != 1
                || m.as_object().is_none_or(|o| o.len() != 5)
                || !m["legacy"].is_object()
                || m["values"]
                    .as_object()
                    .is_none_or(|o| o.values().any(|v| !v.is_string() && !v.is_boolean()))
                || m["unmapped"]
                    .as_array()
                    .is_none_or(|a| !a.iter().all(Value::is_string))
        })
        || v.get("providers").is_some_and(|x| {
            x.as_object().is_none_or(|m| {
                m.iter()
                    .any(|(k, c)| !valid_config(c) || c["providerId"] != k.as_str())
            })
        })
        || v.get("disabledProviders").is_some_and(|x| {
            !x.is_array()
                || disabled(v).len() > 128
                || disabled(v)
                    .iter()
                    .any(|d| !id(d) || !seen.insert(d.as_str()))
        })
    {
        return Err(FAILED);
    }
    Ok(())
}

pub(super) async fn load(cwd: &Path, engine: &str) -> Result<Value> {
    let dir = cwd.join("settings");
    let engine = engine.to_owned();
    spawn_blocking(move || read(&dir, &engine))
        .await
        .map_err(|_| FAILED)?
}

pub(super) enum Edit {
    List,
    Set(Value),
    Disable(String),
    Clear,
}

impl Edit {
    pub(super) fn parse(engine: &str, method: &str, p: &Value, saved: &Value) -> Result<Self> {
        match method {
            "providers.list" => Ok(Self::List),
            "providers.disable" if id(&p["providerId"]) => {
                let key = p["providerId"].as_str().ok_or(FAILED)?;
                Ok(Self::Disable(key.into()))
            }
            "providers.set" if valid_config(&p["config"]) => {
                let mut config = p["config"].clone();
                let key = config["providerId"].as_str().ok_or(FAILED)?;
                if native(engine, key, config["apiType"].as_str()) {
                    validate_endpoint(&config)?;
                    return Ok(Self::Set(config));
                }
                let previous = &saved["providers"][key];
                // 地址和协议均完全一致才允许省略请求头。显式空对象始终清空旧凭据。
                if config.get("headers").is_none() {
                    config["headers"] = if previous["baseUrl"] == config["baseUrl"]
                        && previous["apiType"] == config["apiType"]
                    {
                        previous.get("headers").cloned().unwrap_or(json!({}))
                    } else {
                        json!({})
                    };
                }
                validate_endpoint(&config)?;
                Ok(Self::Set(config))
            }
            _ => Err(FAILED),
        }
    }

    pub(super) fn key(&self) -> Option<&str> {
        match self {
            Self::Set(c) => c["providerId"].as_str(),
            Self::Disable(k) => Some(k),
            _ => None,
        }
    }

    pub(super) fn changed(&self) -> bool {
        !matches!(self, Self::List)
    }

    fn apply(self, engine: &str, saved: &mut Value) -> Result<()> {
        let mut ids = disabled(saved).to_vec();
        match self {
            Self::Set(c) => {
                let key = c["providerId"].as_str().ok_or(FAILED)?.to_owned();
                ids.retain(|id| id != &key);
                saved["providers"][key] = c;
            }
            Self::Disable(key) => {
                if let Some(m) = saved["providers"].as_object_mut() {
                    m.retain(|k, _| k != &key);
                }
                if !ids.contains(&json!(key)) {
                    ids.push(json!(key))
                }
                if ids.len() > 128 {
                    return Err(FAILED);
                }
            }
            Self::Clear => {
                if let Some(m) = saved["providers"].as_object_mut() {
                    m.retain(|key, c| native(engine, key, c["apiType"].as_str()))
                }
                return Ok(());
            }
            Self::List => return Err(FAILED),
        }
        saved["disabledProviders"] = Value::Array(ids);
        Ok(())
    }
}

pub(super) struct Update {
    pub before: Value,
    pub edit: Edit,
}

pub(super) async fn directory(agents: &Path) -> Result<PathBuf> {
    private_directory(&agents.parent().ok_or(FAILED)?.join("settings")).await
}

pub(crate) async fn private_directory(dir: &Path) -> Result<PathBuf> {
    let mut builder = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder
        .recursive(true)
        .create(dir)
        .await
        .map_err(|_| FAILED)?;
    if !tokio::fs::symlink_metadata(dir)
        .await
        .map_err(|_| FAILED)?
        .is_dir()
    {
        return Err(FAILED);
    }
    tokio::fs::canonicalize(dir).await.map_err(|_| FAILED)
}

pub(super) fn commit(dir: &Path, engine: &str, update: Update) -> Result<()> {
    // 网络请求期间不持锁。提交时保留其他端修改的默认选项，路由已变则拒绝过期写入。
    let mut saved = read(dir, engine)?;
    for key in ["providers", "disabledProviders"] {
        if saved.get(key) != update.before.get(key) {
            return Err(FAILED);
        }
    }
    update.edit.apply(engine, &mut saved)?;
    publish(dir, engine, &saved)
}

pub(super) fn publish(dir: &Path, engine: &str, saved: &Value) -> Result<()> {
    publish_limited(dir, engine, saved, records::LIMIT)
}

pub(super) fn publish_limited(dir: &Path, engine: &str, saved: &Value, limit: usize) -> Result<()> {
    let bytes = serde_json::to_vec(saved).map_err(|_| FAILED)?;
    if bytes.len() > limit {
        return Err(FAILED);
    }
    let mut temp = atomic_file::create(dir).map_err(|_| FAILED)?;
    temp.write_all(&bytes).map_err(|_| FAILED)?;
    temp.as_file().sync_all().map_err(|_| FAILED)?;
    atomic_file::publish(temp, &dir.join(format!("{engine}.json"))).map_err(|_| FAILED)
}

async fn list(cx: &ConnectionTo<Agent>) -> Result<Vec<Value>> {
    let data = cx
        .send_request(ListProvidersRequest::new())
        .block_task()
        .await
        .map_err(|_| FAILED)?;
    let mut providers = Vec::with_capacity(data.providers.len());
    let mut ids = BTreeSet::new();
    for p in data.providers {
        // 白名单投影，不把 Agent 扩展元数据或认证请求头传给界面。
        let current = p
            .current
            .map(|c| json!({"apiType":c.api_type,"baseUrl":c.base_url}));
        let item = json!({"providerId":p.provider_id,"supported":p.supported,"required":p.required,"current":current});
        if !id(&item["providerId"])
            || !ids.insert(p.provider_id.0)
            || item["supported"]
                .as_array()
                .is_none_or(|a| !a.iter().all(id))
            || (!item["current"].is_null() && !id(&item["current"]["apiType"]))
        {
            return Err(FAILED);
        }
        providers.push(item)
    }
    Ok(providers)
}

async fn send(cx: &ConnectionTo<Agent>, key: &str, config: Option<&Value>) -> Result<()> {
    let providers = list(cx).await?;
    let provider = providers
        .iter()
        .find(|p| p["providerId"] == key)
        .ok_or(FAILED)?;
    if let Some(c) = config {
        validate_endpoint(c)?;
        if !provider["supported"]
            .as_array()
            .is_some_and(|a| a.contains(&c["apiType"]))
        {
            return Err(FAILED);
        }
        let request: SetProviderRequest = serde_json::from_value(c.clone()).map_err(|_| FAILED)?;
        cx.send_request(request)
            .block_task()
            .await
            .map_err(|_| FAILED)?;
    } else {
        if provider["required"] != false {
            return Err(FAILED);
        }
        cx.send_request(DisableProviderRequest::new(key.to_owned()))
            .block_task()
            .await
            .map_err(|_| FAILED)?;
    }
    Ok(())
}

pub(super) async fn restore(
    cx: &ConnectionTo<Agent>,
    engine: &str,
    saved: &Value,
    supported: bool,
    editing: Option<&Edit>,
) -> Result<()> {
    let replacing = editing.and_then(Edit::key);
    for config in configs(saved) {
        let key = config["providerId"].as_str().ok_or(FAILED)?;
        if native(engine, key, config["apiType"].as_str()) || Some(key) == replacing {
            continue;
        }
        if !supported {
            return Err(FAILED);
        }
        send(cx, key, Some(config)).await?;
    }
    for entry in disabled(saved) {
        let key = entry.as_str().ok_or(FAILED)?;
        if native(engine, key, None) || Some(key) == replacing {
            continue;
        }
        if !supported {
            return Err(FAILED);
        }
        send(cx, key, None).await?;
    }
    Ok(())
}

pub(super) async fn page(cx: &ConnectionTo<Agent>, edit: &Edit, restart: bool) -> Result<Value> {
    match edit {
        Edit::Set(c) => send(cx, edit.key().ok_or(FAILED)?, Some(c)).await?,
        Edit::Disable(key) => send(cx, key, None).await?,
        Edit::List => (),
        Edit::Clear => return Err(FAILED),
    }
    let providers = list(cx).await?;
    Ok(json!({"providers":providers,"restartRequired":restart}))
}
