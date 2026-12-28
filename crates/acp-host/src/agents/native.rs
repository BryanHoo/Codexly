pub(super) mod isolated;
use super::*;
use codexly_service::atomic_file;
use std::{
    env,
    io::{Read, Write},
};
use toml_edit::{DocumentMut, Item, Table, value};

const LIMIT: usize = 1024 * 1024;
const CLAUDE_FIELDS: [&str; 9] = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "AWS_BEARER_TOKEN_BEDROCK",
];

pub(super) struct Update {
    pub path: PathBuf,
    before: Option<String>,
    after: String,
}

pub(super) fn read(path: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && m.len() <= LIMIT as u64 => (),
        _ => return Err(FAILED),
    }
    let mut text = String::new();
    fs::File::open(path)
        .map_err(|_| FAILED)?
        .take((LIMIT + 1) as u64)
        .read_to_string(&mut text)
        .map_err(|_| FAILED)?;
    if text.len() > LIMIT {
        return Err(FAILED);
    }
    Ok(Some(text))
}

impl Update {
    pub fn commit(self) -> Result<()> {
        let dir = self.path.parent().ok_or(FAILED)?;
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.recursive(true).create(dir).map_err(|_| FAILED)?;
        let mut temp = atomic_file::create(dir).map_err(|_| FAILED)?;
        temp.write_all(self.after.as_bytes()).map_err(|_| FAILED)?;
        temp.as_file().sync_all().map_err(|_| FAILED)?;
        // CLI 可能在 ACP 验证期间自行改写配置。锁内逐字复核，拒绝覆盖新内容或符号链接。
        if read(&self.path)? != self.before {
            return Err(FAILED);
        }
        atomic_file::publish(temp, &self.path).map_err(|_| FAILED)
    }
}

pub(super) fn variable(record: &Value, key: &str) -> Option<String> {
    record["env"][key]
        .as_str()
        .map(str::to_owned)
        .or_else(|| env::var(key).ok())
        .filter(|s| !s.trim().is_empty())
}

pub(super) fn path(engine: &str, record: &Value) -> Result<PathBuf> {
    let (key, folder, file) = if engine == "codex" {
        ("CODEX_HOME", ".codex", "config.toml")
    } else {
        ("CLAUDE_CONFIG_DIR", ".claude", "settings.json")
    };
    let dir = variable(record, key)
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|p| p.join(folder)))
        .ok_or(FAILED)?;
    if !dir.is_absolute() {
        return Err(FAILED);
    }
    Ok(dir.join(file))
}

fn endpoint(s: &str) -> bool {
    reqwest::Url::parse(s).is_ok_and(|url| {
        matches!(url.scheme(), "https" | "http")
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

fn bearer<'a>(key: &str, v: &'a str) -> Option<&'a str> {
    if !key.eq_ignore_ascii_case("authorization") || !v.get(..7)?.eq_ignore_ascii_case("bearer ") {
        return None;
    }
    v.get(7..).filter(|s| !s.trim().is_empty())
}

fn profile(doc: &DocumentMut) -> Option<&Item> {
    doc.get("profiles")?.get(doc.get("profile")?.as_str()?)
}

fn configured_variable(record: &Value, key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    !key.is_empty()
        && !key.contains(['=', '\0'])
        && !upper.starts_with("CODEXLY_")
        && !matches!(
            upper.as_str(),
            "MODEL_PROVIDER" | "CODEX_CONFIG" | "CODEX_HOME" | "CODEX_SQLITE_HOME"
        )
        && variable(record, key).is_some()
}

fn credential_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "authorization" | "x-api-key" | "api-key"
    )
}

fn codex_route(doc: &DocumentMut, record: &Value) -> Value {
    let effective = |key: &str| {
        profile(doc)
            .and_then(|p| p.get(key))
            .or_else(|| doc.get(key))
    };
    let id = effective("model_provider")
        .and_then(Item::as_str)
        .unwrap_or("openai");
    let provider = doc.get("model_providers").and_then(|p| p.get(id));
    let get = |key: &str| provider.and_then(|p| p.get(key));
    let url = get("base_url")
        .or_else(|| effective("openai_base_url"))
        .and_then(Item::as_str);
    let mut headers = json!({});
    if let Some(table) = get("http_headers").and_then(Item::as_table_like) {
        for (k, v) in table.iter() {
            if let Some(s) = v.as_str() {
                headers[k] = json!(s)
            }
        }
    }
    if let Some(token) = get("experimental_bearer_token").and_then(Item::as_str) {
        headers["Authorization"] = json!(format!("Bearer {token}"));
    }
    // 身份页只公开凭据是否可用。环境变量的值不参与配置回写，也不进入 ACP 请求。
    let env_auth = get("env_key")
        .and_then(Item::as_str)
        .is_some_and(|key| configured_variable(record, key))
        || get("env_http_headers")
            .and_then(Item::as_table_like)
            .is_some_and(|h| {
                h.iter().any(|(name, v)| {
                    credential_header(name)
                        && v.as_str()
                            .is_some_and(|key| configured_variable(record, key))
                })
            });
    json!({"apiType":"openai","baseUrl":url,"headers":headers,"envAuth":env_auth,"requiresAccount":get("requires_openai_auth").and_then(Item::as_bool)==Some(true)})
}

fn codex(text: &str, edit: &providers::Edit, reuse_env: bool) -> Result<String> {
    use providers::Edit;
    let mut doc = text.parse::<DocumentMut>().map_err(|_| FAILED)?;
    if doc.get("profile").is_some_and(|p| !p.is_str())
        || doc.get("model_provider").is_some_and(|p| !p.is_str())
        || profile(&doc)
            .and_then(|p| p.get("model_provider"))
            .is_some_and(|v| !v.is_str())
    {
        return Err(FAILED);
    }
    let selected = doc.get("profile").and_then(Item::as_str).map(str::to_owned);
    let scoped = profile(&doc).is_some_and(|p| p.get("model_provider").is_some());
    let active = profile(&doc)
        .and_then(|p| p.get("model_provider"))
        .or_else(|| doc.get("model_provider"))
        .and_then(Item::as_str)
        .unwrap_or("openai")
        .to_owned();
    // Codex 用供应商 ID 绑定会话。编辑已有网关时原地更新，只有首次配置
    // 或从内置 openai 切到自定义 API 时才选用区分大小写的 OpenAI。
    let slot = match edit {
        Edit::Set(_) if active == "openai" || active.trim().is_empty() => "OpenAI",
        Edit::Set(_) => active.as_str(),
        Edit::Disable(_) | Edit::Clear => "openai",
        Edit::List => return Err(FAILED),
    };
    if let Edit::Set(input) = edit {
        if doc.get("model_providers").is_none() {
            let mut table = Table::new();
            table.set_implicit(true);
            doc["model_providers"] = Item::Table(table)
        }
        let providers = doc
            .get_mut("model_providers")
            .and_then(Item::as_table_mut)
            .ok_or(FAILED)?;
        let mut route = Table::new();
        route["name"] = value("Codexly");
        if let Some(old) = providers.get(slot) {
            // 保留原名称和连接选项。换地址或显式替换密钥时不继承认证信息，
            // 也不从未选中的同名表里取凭据。
            for (key, item) in old.as_table_like().ok_or(FAILED)?.iter() {
                if matches!(
                    key,
                    "name"
                        | "capabilities"
                        | "supports_websockets"
                        | "request_max_retries"
                        | "stream_max_retries"
                        | "stream_idle_timeout_ms"
                        | "websocket_connect_timeout_ms"
                ) || (reuse_env
                    && slot == active
                    && matches!(key, "env_key" | "env_http_headers"))
                {
                    route[key] = item.clone();
                }
            }
        }
        route["base_url"] = value(input["baseUrl"].as_str().ok_or(FAILED)?);
        route["wire_api"] = value("responses");
        let mut custom = Table::new();
        for (k, v) in input["headers"].as_object().ok_or(FAILED)? {
            let v = v.as_str().ok_or(FAILED)?;
            if let Some(token) = bearer(k, v) {
                route["experimental_bearer_token"] = value(token)
            } else {
                custom.insert(k, value(v));
            }
        }
        if !custom.is_empty() {
            route["http_headers"] = Item::Table(custom)
        }
        providers.insert(slot, Item::Table(route));
    } else if (matches!(edit, Edit::Disable(_)) || matches!(active.as_str(), "OpenAI" | "Codexly"))
        && let Some(table) = doc.get_mut("model_providers").and_then(Item::as_table_mut)
        && table
            .get(&active)
            .and_then(|p| p.get("name"))
            .and_then(Item::as_str)
            == Some("Codexly")
    {
        // 登录或退出官方账号时，只清理原有的托管槽位，其他自定义 ID 可能也叫 Codexly。
        table.remove(&active);
        if table.is_empty() {
            doc.remove("model_providers");
        }
    }
    doc.remove("openai_base_url");
    if let Some(key) = selected
        && let Some(p) = doc.get_mut("profiles").and_then(|p| p.get_mut(&key))
    {
        p.as_table_like_mut()
            .ok_or(FAILED)?
            .remove("openai_base_url");
        if scoped && slot != active {
            let old = p
                .get_mut("model_provider")
                .and_then(Item::as_value_mut)
                .ok_or(FAILED)?;
            let decor = old.decor().clone();
            *old = slot.into();
            *old.decor_mut() = decor;
        }
    }
    if !scoped && (slot != active || doc.get("model_provider").is_none()) {
        let mut next = value(slot);
        if let Some(old) = doc.get("model_provider") {
            *next.as_value_mut().ok_or(FAILED)?.decor_mut() =
                old.as_value().ok_or(FAILED)?.decor().clone();
        }
        doc["model_provider"] = next;
    }
    let mut rendered = doc.to_string();
    if text.contains("\r\n") {
        rendered = rendered.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    let check = rendered.parse::<DocumentMut>().map_err(|_| FAILED)?;
    if profile(&check)
        .and_then(|p| p.get("model_provider"))
        .or_else(|| check.get("model_provider"))
        .and_then(Item::as_str)
        != Some(slot)
    {
        return Err(FAILED);
    }
    Ok(rendered)
}

fn claude_route(env: &Value) -> Value {
    let on = |name: &str| {
        env[name]
            .as_str()
            .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
    };
    let (api, key, token) = if on("CLAUDE_CODE_USE_BEDROCK") {
        ("bedrock", CLAUDE_FIELDS[1], "AWS_BEARER_TOKEN_BEDROCK")
    } else if on("CLAUDE_CODE_USE_VERTEX") {
        ("vertex", CLAUDE_FIELDS[2], "")
    } else {
        ("anthropic", CLAUDE_FIELDS[0], "ANTHROPIC_AUTH_TOKEN")
    };
    let mut headers = json!({});
    for line in env["ANTHROPIC_CUSTOM_HEADERS"]
        .as_str()
        .unwrap_or_default()
        .lines()
    {
        if let Some((k, v)) = line.split_once(':') {
            headers[k.trim()] = json!(v.trim());
        }
    }
    if let Some(t) = env[token].as_str().filter(|s| !s.trim().is_empty()) {
        headers["Authorization"] = json!(format!("Bearer {t}"))
    } else if api == "anthropic" && env["ANTHROPIC_API_KEY"].is_string() {
        headers["x-api-key"] = env["ANTHROPIC_API_KEY"].clone()
    }
    json!({"apiType":api,"baseUrl":env[key],"headers":headers})
}

fn claude(text: &str, input: Option<&Value>, record: &Value) -> Result<String> {
    let mut config = claude_json(text)?;
    if CLAUDE_FIELDS.iter().any(|k| variable(record, k).is_some())
        || (input.is_some()
            && (config.get("apiKeyHelper").is_some()
                || variable(record, "CLAUDE_CODE_OAUTH_TOKEN").is_some()
                || config["env"].get("CLAUDE_CODE_OAUTH_TOKEN").is_some()))
    {
        return Err(FAILED);
    }
    if config.get("env").is_none() {
        config["env"] = json!({})
    }
    let vars = config["env"].as_object_mut().ok_or(FAILED)?;
    for key in CLAUDE_FIELDS {
        vars.remove(key);
    }
    if let Some(c) = input {
        let api = c["apiType"].as_str().ok_or(FAILED)?;
        let address = match api {
            "anthropic" => CLAUDE_FIELDS[0],
            "bedrock" => {
                vars.insert("CLAUDE_CODE_USE_BEDROCK".into(), json!("1"));
                CLAUDE_FIELDS[1]
            }
            "vertex" => {
                vars.insert("CLAUDE_CODE_USE_VERTEX".into(), json!("1"));
                CLAUDE_FIELDS[2]
            }
            _ => return Err(FAILED),
        };
        vars.insert(address.into(), c["baseUrl"].clone());
        let mut custom = Vec::new();
        for (k, v) in c["headers"].as_object().ok_or(FAILED)? {
            let v = v.as_str().ok_or(FAILED)?;
            if api == "anthropic" && k.eq_ignore_ascii_case("x-api-key") {
                vars.insert("ANTHROPIC_API_KEY".into(), json!(v));
            } else if api != "vertex"
                && let Some(token) = bearer(k, v)
            {
                vars.insert(
                    if api == "bedrock" {
                        "AWS_BEARER_TOKEN_BEDROCK"
                    } else {
                        "ANTHROPIC_AUTH_TOKEN"
                    }
                    .into(),
                    json!(token),
                );
            } else {
                custom.push(format!("{k}: {v}"))
            }
        }
        if !custom.is_empty() {
            vars.insert("ANTHROPIC_CUSTOM_HEADERS".into(), json!(custom.join("\n")));
        }
        if api == "anthropic" {
            match (
                vars.contains_key("ANTHROPIC_API_KEY"),
                vars.contains_key("ANTHROPIC_AUTH_TOKEN"),
            ) {
                (true, true) => return Err(FAILED),
                // 免密网关不能意外回退到本机个人账号。
                (false, false) => {
                    vars.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(" "));
                }
                _ => (),
            }
        }
    }
    if vars.is_empty() {
        config.as_object_mut().ok_or(FAILED)?.remove("env");
    }
    Ok(serde_json::to_string_pretty(&config).map_err(|_| FAILED)? + "\n")
}

fn claude_json(text: &str) -> Result<Value> {
    let config: Value =
        serde_json::from_str(if text.is_empty() { "{}" } else { text }).map_err(|_| FAILED)?;
    if !config.is_object() || config.get("env").is_some_and(|v| !v.is_object()) {
        return Err(FAILED);
    }
    Ok(config)
}

fn route(engine: &str, text: &str, record: &Value, inherit: bool) -> Result<Value> {
    if engine == "codex" {
        return Ok(codex_route(
            &text.parse::<DocumentMut>().map_err(|_| FAILED)?,
            record,
        ));
    }
    let mut config = claude_json(text)?;
    if inherit {
        for key in CLAUDE_FIELDS {
            if config["env"].get(key).is_none()
                && let Some(v) = variable(record, key)
            {
                config["env"][key] = json!(v);
            }
        }
    }
    Ok(claude_route(&config["env"]))
}

async fn source(engine: &str, record: &Value) -> Result<(PathBuf, Option<String>, Value)> {
    if engine == "codex"
        && ["MODEL_PROVIDER", "OPENAI_BASE_URL"]
            .iter()
            .any(|k| variable(record, k).is_some())
    {
        return Err(FAILED);
    }
    // 仅允许明确不改变供应商的模型选项。路径型键或 profile 覆盖可能改变实际路由。
    let mut overrides = json!({});
    if engine == "codex"
        && let Some(raw) = variable(record, "CODEX_CONFIG")
    {
        if raw.len() > LIMIT {
            return Err(FAILED);
        }
        overrides = serde_json::from_str(&raw).map_err(|_| FAILED)?;
        if overrides.as_object().is_none_or(|m| {
            m.iter().any(|(k, v)| {
                !v.is_string()
                    || !matches!(
                        k.as_str(),
                        "model"
                            | "model_reasoning_effort"
                            | "model_reasoning_summary"
                            | "model_verbosity"
                    )
            })
        }) {
            return Err(FAILED);
        }
    }
    let path = path(engine, record)?;
    let source = path.clone();
    let before = spawn_blocking(move || read(&source))
        .await
        .map_err(|_| FAILED)??;
    Ok((path, before, overrides))
}

pub(super) struct Route {
    pub record: Value,
    pub home: Option<isolated::Home>,
}

// 旧 ID 只用于通过 Codex 的线程校验，地址和凭据只取自当前配置。
pub(super) async fn resume_record(record: &Value, target: &str) -> Result<Route> {
    // 与旧宿主一致，长度按 Unicode 字符计算。非 ASCII 名称走独立 TOML 表，避免 CLI 展开键名。
    static ID: OnceLock<regex::Regex> = OnceLock::new();
    if matches!(target, "__proto__" | "constructor" | "prototype")
        || !ID
            .get_or_init(|| regex::Regex::new(r"^[\p{L}\p{N}_.-]+$").unwrap())
            .is_match(target)
        || target.chars().count() > 128
    {
        return Err(FAILED);
    }
    let (_, text, mut overrides) = source("codex", record).await?;
    let doc = text
        .unwrap_or_default()
        .parse::<DocumentMut>()
        .map_err(|_| FAILED)?;
    let providers = doc.get("model_providers");
    if providers.is_some_and(|p| !p.is_table_like())
        || doc.get("openai_base_url").is_some()
        || profile(&doc)
            .and_then(|p| p.get("openai_base_url"))
            .is_some()
    {
        return Err(FAILED);
    }
    let active = profile(&doc)
        .and_then(|p| p.get("model_provider"))
        .or_else(|| doc.get("model_provider"));
    if active.map_or(Some("openai"), Item::as_str) == Some(target) {
        return Err(FAILED);
    }
    let isolate = !target.is_ascii()
        || target == "openai"
        || target.contains('.')
        || providers.is_some_and(|p| p.get(target).is_some());
    let mut launch = record.clone();
    let env = &mut launch["env"];
    let provider = if active.is_none_or(|id| id.as_str() == Some("openai")) {
        if providers.is_some_and(|p| p.get("openai").is_some()) {
            return Err(FAILED);
        }
        json!({"name":"OpenAI","wire_api":"responses","requires_openai_auth":true,"supports_websockets":true})
    } else {
        let current = providers
            .and_then(|p| p.get(active?.as_str()?))
            .and_then(Item::as_table_like)
            .ok_or(FAILED)?;
        if current.iter().any(|(k, _)| {
            !matches!(
                k,
                "name"
                    | "base_url"
                    | "wire_api"
                    | "experimental_bearer_token"
                    | "http_headers"
                    | "env_key"
                    | "env_http_headers"
                    | "requires_openai_auth"
            )
        }) || current
            .get("wire_api")
            .is_some_and(|v| v.as_str() != Some("responses"))
            || current
                .get("requires_openai_auth")
                .is_some_and(|v| !v.is_bool())
        {
            return Err(FAILED);
        }
        let url = current
            .get("base_url")
            .and_then(Item::as_str)
            .filter(|s| endpoint(s))
            .ok_or(FAILED)?;
        let mut provider = json!({"name":"Codexly","base_url":url,"wire_api":"responses","requires_openai_auth":false});
        // ACP 会把 CODEX_CONFIG 展开为命令行参数，只传环境变量名，不传令牌或请求头原文。
        if let Some(token) = current.get("experimental_bearer_token") {
            if current.get("env_key").is_some() {
                return Err(FAILED);
            }
            env["CODEXLY_PROVIDER_TOKEN"] = json!(
                token
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or(FAILED)?
            );
            provider["env_key"] = json!("CODEXLY_PROVIDER_TOKEN");
        } else if let Some(key) = current.get("env_key") {
            let key = key.as_str().ok_or(FAILED)?;
            if !configured_variable(record, key) {
                return Err(FAILED);
            }
            provider["env_key"] = json!(key);
        }
        // 旧配置可能同时声明账号认证和网关密钥。跨 ID 恢复只使用显式网关密钥，绝不回退到个人账号。
        if current.get("requires_openai_auth").and_then(Item::as_bool) == Some(true)
            && provider.get("env_key").is_none()
        {
            return Err(FAILED);
        }
        let mut names = BTreeSet::new();
        for field in ["env_http_headers", "http_headers"] {
            let Some(headers) = current.get(field) else {
                continue;
            };
            for (i, (name, value)) in headers.as_table_like().ok_or(FAILED)?.iter().enumerate() {
                if !names.insert(name.to_ascii_lowercase()) || names.len() > 128 {
                    return Err(FAILED);
                }
                let value = value.as_str().ok_or(FAILED)?;
                let key = if field == "env_http_headers" {
                    if !configured_variable(record, value) {
                        return Err(FAILED);
                    }
                    value.to_owned()
                } else {
                    let key = format!("CODEXLY_PROVIDER_HEADER_{i}");
                    env[&key] = json!(value);
                    key
                };
                provider["env_http_headers"][name] = json!(key);
            }
        }
        provider
    };
    env["MODEL_PROVIDER"] = json!(target);
    overrides["model_provider"] = json!(target);
    if !isolate {
        overrides["model_providers"] = json!({(target):provider});
    }
    env["CODEX_CONFIG"] = json!(overrides.to_string());
    if isolate {
        let target = target.to_owned();
        return spawn_blocking(move || {
            let home = isolated::create(doc, &mut launch, &target, &provider)?;
            Ok(Route {
                record: launch,
                home: Some(home),
            })
        })
        .await
        .map_err(|_| FAILED)?;
    }
    Ok(Route {
        record: launch,
        home: None,
    })
}

// 登录前记录旧路由，成功后再由 native-config 锁内的原文比较保护并发编辑。
pub(super) async fn reset(engine: &str, record: &Value) -> Result<Option<Update>> {
    let (path, before, _) = source(engine, record).await?;
    let Some(text) = before.as_deref() else {
        return Ok(None);
    };
    let after = if engine == "codex" {
        let doc = text.parse::<DocumentMut>().map_err(|_| FAILED)?;
        let active = profile(&doc)
            .and_then(|p| p.get("model_provider"))
            .or_else(|| doc.get("model_provider"));
        if active.is_none_or(|v| v.as_str() == Some("openai"))
            && doc.get("openai_base_url").is_none()
            && profile(&doc)
                .and_then(|p| p.get("openai_base_url"))
                .is_none()
        {
            return Ok(None);
        }
        codex(text, &providers::Edit::Clear, false)?
    } else {
        if !route(engine, text, record, false)?["baseUrl"]
            .as_str()
            .is_some_and(endpoint)
        {
            return Ok(None);
        }
        claude(text, None, record)?
    };
    if after.len() > LIMIT {
        return Err(FAILED);
    }
    Ok(Some(Update {
        path,
        before,
        after,
    }))
}

pub(super) async fn prepare(
    engine: &str,
    record: &Value,
    edit: &mut providers::Edit,
) -> Result<Option<Update>> {
    let valid_key = edit.key() == Some("openai");
    let input = match edit {
        providers::Edit::Set(c)
            if providers::native(
                engine,
                c["providerId"].as_str().ok_or(FAILED)?,
                c["apiType"].as_str(),
            ) =>
        {
            Some(c)
        }
        providers::Edit::Disable(id) if providers::native(engine, id, None) => None,
        _ => return Ok(None),
    };
    if engine == "codex" && !valid_key {
        return Err(FAILED);
    }
    let (path, before, _) = source(engine, record).await?;
    let text = before.as_deref().unwrap_or_default();
    let mut reuse_env = false;
    if let Some(c) = input {
        if !endpoint(c["baseUrl"].as_str().ok_or(FAILED)?)
            || (engine == "codex" && c["apiType"] != "openai")
        {
            return Err(FAILED);
        }
        // 同协议同地址才复用文件内的请求头，绝不从进程环境、钥匙串或 auth.json 复制密钥。
        if c.get("headers").is_none() {
            let old = route(engine, text, record, false)?;
            c["headers"] = if old["baseUrl"] == c["baseUrl"] && old["apiType"] == c["apiType"] {
                reuse_env = true;
                old["headers"].clone()
            } else {
                json!({})
            };
        }
        let mut names = BTreeSet::new();
        if c["headers"].as_object().is_none_or(|m| {
            m.len() > 128
                || m.keys()
                    .any(|name| !names.insert(name.to_ascii_lowercase()))
        }) {
            return Err(FAILED);
        }
    }
    let after = if engine == "codex" {
        codex(text, edit, reuse_env)?
    } else if let providers::Edit::Set(c) = edit {
        claude(text, Some(c), record)?
    } else {
        claude(text, None, record)?
    };
    if after.len() > LIMIT {
        return Err(FAILED);
    }
    Ok(Some(Update {
        path,
        before,
        after,
    }))
}

pub(super) async fn project(engine: &str, record: &Value, page: &mut Value) {
    if !matches!(engine, "codex" | "claude")
        || page.get("connection").is_some()
        || page["providerRestoreFailed"] == true
    {
        return;
    }
    let Ok(path) = path(engine, record) else {
        return;
    };
    let Ok(Ok(text)) = spawn_blocking(move || read(&path)).await else {
        return;
    };
    let Ok(route) = route(engine, text.as_deref().unwrap_or_default(), record, true) else {
        return;
    };
    let Some(url) = route["baseUrl"].as_str().filter(|s| endpoint(s)) else {
        return;
    };
    // 只有供应商列表包含 providers。可变索引会给身份页插入 null，导致客户端拒绝整份配置。
    if let Some(list) = page.get_mut("providers").and_then(Value::as_array_mut) {
        for item in list {
            let key = item["providerId"].as_str().unwrap_or_default();
            if (if engine == "codex" {
                key == "openai"
            } else {
                providers::native(engine, key, None)
            }) && item["supported"]
                .as_array()
                .is_some_and(|a| a.contains(&route["apiType"]))
            {
                item["current"] = json!({"baseUrl":url,"apiType":route["apiType"]});
            }
        }
    } else {
        let credentials = route["envAuth"] == true
            || route["headers"]
                .as_object()
                .is_some_and(|h| h.keys().any(|k| credential_header(k)));
        if route["requiresAccount"] == true && !credentials && page["authStatus"]["kind"] == "none"
        {
            return;
        }
        page["connection"] = json!({"source":"native","baseUrl":url,"apiType":route["apiType"],"hasCredentials":credentials});
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resume_never_merges_a_previous_route_or_forwards_account_auth_to_a_gateway() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("config.toml");
        let record = json!({"env":{"CODEX_HOME":tmp.path(),"CODEX_CONFIG":"","MODEL_PROVIDER":"","OPENAI_BASE_URL":""}});
        fs::write(
            &file,
            "[model_providers.old]\nbase_url='https://old.example'",
        )
        .unwrap();
        for target in ["openai", "bad/key", "bad\nid", "__proto__"] {
            assert!(resume_record(&record, target).await.is_err());
        }
        let launch = resume_record(&record, "previous").await.unwrap();
        let config: Value =
            serde_json::from_str(launch.record["env"]["CODEX_CONFIG"].as_str().unwrap()).unwrap();
        let provider = &config["model_providers"]["previous"];
        assert_eq!(provider["requires_openai_auth"], true);
        assert!(provider.get("base_url").is_none());
        fs::write(file,"model_provider='new'\n[model_providers.new]\nbase_url='https://current.example'\nrequires_openai_auth=true").unwrap();
        assert!(resume_record(&record, "previous").await.is_err());
    }

    #[tokio::test]
    async fn resume_preserves_model_overrides_and_current_environment_references() {
        let root = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join("config.toml"),
            r#"model_provider="current"
[model_providers.current]
base_url="https://current.example"
env_key="GATEWAY_KEY"
requires_openai_auth=true
env_http_headers={X-Team="TEAM_HEADER"}
"#,
        )
        .unwrap();
        let mut record = json!({"env":{"CODEX_HOME":root.path(),"MODEL_PROVIDER":"","OPENAI_BASE_URL":"","GATEWAY_KEY":"private-key","TEAM_HEADER":"private-team","CODEX_CONFIG":r#"{"model":"example","model_reasoning_effort":"high"}"#}});
        for target in ["previous", "old.gateway"] {
            let route = resume_record(&record, target).await.unwrap();
            let env = &route.record["env"];
            let raw = env["CODEX_CONFIG"].as_str().unwrap();
            assert!(!raw.contains("private-"));
            let config: Value = serde_json::from_str(raw).unwrap();
            assert_eq!(config["model"], "example");
            assert_eq!(config["model_reasoning_effort"], "high");
            assert_eq!(config["model_provider"], target);
            if route.home.is_some() {
                let text = fs::read_to_string(
                    Path::new(env["CODEX_HOME"].as_str().unwrap()).join("config.toml"),
                )
                .unwrap();
                assert!(!text.contains("private-"));
                let doc = text.parse::<DocumentMut>().unwrap();
                assert_eq!(
                    doc["model_providers"][target]["env_http_headers"]["X-Team"].as_str(),
                    Some("TEAM_HEADER")
                );
            } else {
                assert_eq!(
                    config["model_providers"][target]["requires_openai_auth"],
                    false
                );
                assert_eq!(config["model_providers"][target]["env_key"], "GATEWAY_KEY");
                assert_eq!(
                    config["model_providers"][target]["env_http_headers"]["X-Team"],
                    "TEAM_HEADER"
                );
            }
        }
        for key in ["GATEWAY_KEY", "TEAM_HEADER"] {
            let mut missing = record.clone();
            missing["env"][key] = json!("");
            assert!(resume_record(&missing, "previous").await.is_err());
        }
        for invalid in [
            "{",
            "[]",
            r#"{"model_provider":"foreign"}"#,
            r#"{"model_providers":{"old":{}}}"#,
        ] {
            record["env"]["CODEX_CONFIG"] = json!(invalid);
            assert!(resume_record(&record, "previous").await.is_err());
        }
    }

    #[test]
    fn codex_first_custom_save_uses_openai_and_preserves_other_providers() {
        let headers = json!({"X-Route":"qa"});
        let config =
            providers::Edit::Set(json!({"baseUrl":"https://gateway.example","headers":headers}));
        for original in [
            "profile = [",
            "model_provider = 42",
            "model_provider='work'\n[model_providers]\nwork=42",
        ] {
            assert!(codex(original, &config, false).is_err());
        }
        for original in [
            "",
            "model='keep'",
            "model_provider='openai'",
            "model_provider=''",
        ] {
            let updated = codex(original, &config, false).unwrap();
            let doc = updated.parse::<DocumentMut>().unwrap();
            assert_eq!(doc["model_provider"].as_str(), Some("OpenAI"));
            assert_eq!(
                doc["model_providers"]["OpenAI"]["base_url"].as_str(),
                Some("https://gateway.example")
            );
        }
        let updated = codex(
            "# preserved\r\nmodel_provider='openai' # active\r\n[model_providers.OpenAI]\r\nname='user'\r\nexperimental_bearer_token='stale'\r\n[model_providers.Codexly]\r\nname='other'\r\n",
            &config,
            false,
        )
        .unwrap();
        assert!(updated.contains("# preserved\r\n") && updated.contains("# active\r\n"));
        let doc = updated.parse::<DocumentMut>().unwrap();
        assert_eq!(doc["model_provider"].as_str(), Some("OpenAI"));
        assert_eq!(
            doc["model_providers"]["OpenAI"]["name"].as_str(),
            Some("user")
        );
        assert_eq!(
            doc["model_providers"]["Codexly"]["name"].as_str(),
            Some("other")
        );
        assert!(!updated.contains("stale"));
        let route = codex_route(&doc, &Value::Null);
        assert_eq!(route["headers"], headers);
    }

    #[test]
    fn codex_edit_keeps_the_selected_id_and_transport_settings() {
        for id in ["Codexly", "OpenAI", "company.gateway", "公司网关"] {
            let original = format!(
                r#"model_provider="{id}"
[model_providers."{id}"]
name="My gateway"
base_url="https://current.example"
env_key="OLD_KEY"
supports_websockets=false
request_max_retries=3
"#
            );
            let key = json!({"baseUrl":"https://current.example","headers":{"Authorization":"Bearer new-key"}});
            let updated = codex(&original, &providers::Edit::Set(key), false).unwrap();
            let doc = updated.parse::<DocumentMut>().unwrap();
            assert_eq!(doc["model_provider"].as_str(), Some(id));
            let provider = &doc["model_providers"][id];
            assert_eq!(
                provider["experimental_bearer_token"].as_str(),
                Some("new-key")
            );
            assert!(provider.get("env_key").is_none());
            let url = json!({"baseUrl":"https://next.example","headers":{}});
            let updated = codex(&updated, &providers::Edit::Set(url), false).unwrap();
            let doc = updated.parse::<DocumentMut>().unwrap();
            assert_eq!(doc["model_provider"].as_str(), Some(id));
            let provider = &doc["model_providers"][id];
            assert_eq!(provider["base_url"].as_str(), Some("https://next.example"));
            assert_eq!(provider["name"].as_str(), Some("My gateway"));
            assert_eq!(provider["request_max_retries"].as_integer(), Some(3));
            assert_eq!(provider["supports_websockets"].as_bool(), Some(false));
            assert!(!updated.contains("new-key"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn config_replaced_by_symlink_during_handshake_is_never_published() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        let target = root.path().join("other");
        fs::write(&target, "{}").unwrap();
        let update = Update {
            path: path.clone(),
            before: Some("{}".into()),
            after: "changed".into(),
        };
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert!(update.commit().is_err());
        assert!(path.is_symlink());
        assert_eq!(fs::read_to_string(target).unwrap(), "{}");
    }
}
