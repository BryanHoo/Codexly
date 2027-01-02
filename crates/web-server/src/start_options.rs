//! CLI 与登录项共用的启动参数边界。仅前台与登记命令读取环境白名单。
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const DEFAULT_PORT: u16 = 3210;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Start,
    Enable,
    Managed,
    Repair,
}

#[derive(Deserialize)]
struct Input {
    mode: Mode,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    environment: HashMap<String, String>,
    saved: Option<Options>,
}

#[derive(Default)]
pub struct Parsed {
    pub options: Options,
    pub generated: bool,
    pub now: bool,
    pub duration: Option<u64>,
}
#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub port: Option<u16>,
    pub lan: Option<bool>,
    pub no_open: Option<bool>,
    pub allow_external_files: Option<bool>,
    pub workspace_roots: Option<Vec<String>>,
    pub allowed_hosts: Option<Vec<String>>,
    pub lan_password: Option<String>,
    pub session_ttl: Option<String>,
}

fn ttl(value: &str) -> Result<u64, &'static str> {
    const INVALID: &str =
        "Invalid session TTL; use a positive integer followed by ms, s, m, h, or d";
    let (digits, unit) = value.split_at(value.find(|c: char| !c.is_ascii_digit()).ok_or(INVALID)?);
    let scale = match unit {
        "ms" => 1,
        "s" => 1000,
        "m" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        _ => return Err(INVALID),
    };
    // v1 配置和客户端均使用 JS 安全整数毫秒，乘法溢出不能退化成永久会话。
    digits
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(scale))
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or(INVALID)
}

pub(crate) fn password(value: &str) -> Result<(), &'static str> {
    // 保留 v1 对 UTF-16 长度及 ASCII 大小写、数字的要求。
    if (16..=128).contains(&value.encode_utf16().count())
        && value.bytes().any(|b| b.is_ascii_uppercase())
        && value.bytes().any(|b| b.is_ascii_lowercase())
        && value.bytes().any(|b| b.is_ascii_digit())
    {
        Ok(())
    } else {
        Err(
            "Invalid LAN password; expected 16 to 128 characters with uppercase, lowercase, and number",
        )
    }
}

/// 检查 URL 解析器已转换为 ASCII 的域名，供启动参数和请求 Host 共用。
pub(crate) fn valid_domain_name(name: &str) -> bool {
    name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn domain(value: &str) -> Result<String, &'static str> {
    const INVALID: &str =
        "Invalid allowed Host; expected a domain name without scheme, port, or wildcard";
    // 与 HTTP Host 检查使用同一个 IDNA 解析器，先拒绝 URL 分隔符，防止静默截取主机名。
    if value.contains(['/', '\\', ':', '@', '?', '#', '%'])
        || value.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(INVALID);
    }
    let url = url::Url::parse(&format!("http://{value}")).map_err(|_| INVALID)?;
    url.domain()
        .filter(|name| valid_domain_name(name))
        .map(String::from)
        .ok_or(INVALID)
}

fn port(value: &str) -> Result<u16, &'static str> {
    value
        .parse::<u16>()
        .ok()
        .filter(|&n| n > 0 && !value.starts_with('+'))
        .ok_or("--port 必须是 1 到 65535 之间的整数")
}

fn parse(input: Input) -> Result<Parsed, String> {
    let Input {
        mode,
        args,
        environment,
        saved,
    } = input;
    let mut now = false;
    let mut opts = if mode == Mode::Managed {
        // 登录时只读取已经冻结的配置，不允许环境或额外参数改变授权范围。
        let saved = saved.ok_or("缺少自启动配置")?;
        if !args.is_empty()
            || saved.no_open != Some(true)
            || saved.port.is_none_or(|p| p == 0)
            || (saved.lan == Some(true) && saved.lan_password.is_none())
        {
            return Err("自启动配置无效".into());
        }
        saved
    } else {
        let mut opts = Options::default();
        let mut seen = HashSet::new();
        let mut args = args.iter().map(String::as_str);
        while let Some(key) = args.next() {
            if !matches!(key, "--allowed-host" | "--workspace") && !seen.insert(key) {
                return Err(format!("选项重复: {key}"));
            }
            if key == "--now" && matches!(mode, Mode::Enable | Mode::Repair) {
                now = true;
                continue;
            }
            if mode == Mode::Repair {
                return Err(format!("未知选项: {key}"));
            }
            let mut value = || {
                args.next()
                    .filter(|s| !s.is_empty() && !s.starts_with("--"))
                    .ok_or_else(|| format!("选项缺少值: {key}"))
            };
            match key {
                "--lan" => opts.lan = Some(true),
                "--allow-external-files" => opts.allow_external_files = Some(true),
                "--no-open" if mode == Mode::Start => opts.no_open = Some(true),
                "--port" => opts.port = Some(port(value()?)?),
                "--lan-password" => opts.lan_password = Some(value()?.into()),
                "--session-ttl" => opts.session_ttl = Some(value()?.into()),
                "--workspace" => opts
                    .workspace_roots
                    .get_or_insert_default()
                    .push(value()?.into()),
                "--allowed-host" => opts
                    .allowed_hosts
                    .get_or_insert_default()
                    .push(value()?.into()),
                _ if key.starts_with("--lan-password=") => {
                    return Err("选项缺少值: --lan-password".into());
                }
                _ => return Err(format!("未知选项: {key}")),
            }
        }
        if mode == Mode::Repair {
            return Ok(Parsed {
                now,
                ..Default::default()
            });
        }
        let env = |key: &str| {
            environment
                .get(key)
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
        };
        if opts.port.is_none() {
            opts.port = Some(
                env("CODEXLY_PORT")
                    .map(port)
                    .transpose()?
                    .unwrap_or(DEFAULT_PORT),
            );
        }
        opts.lan_password = opts
            .lan_password
            .or_else(|| env("CODEXLY_LAN_PASSWORD").map(String::from));
        opts.session_ttl = opts
            .session_ttl
            .or_else(|| env("CODEXLY_SESSION_TTL").map(String::from));
        opts.workspace_roots = opts
            .workspace_roots
            .or_else(|| env("CODEXLY_WORKSPACE").map(|v| vec![v.into()]));
        opts.allowed_hosts = opts.allowed_hosts.or_else(|| {
            env("CODEXLY_ALLOWED_HOSTS").map(|v| {
                v.split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect()
            })
        });
        if mode == Mode::Enable {
            opts.no_open = Some(true);
        }
        opts
    };
    let lan = opts.lan == Some(true);
    if opts.allow_external_files == Some(true) {
        if !lan {
            return Err("--allow-external-files 只能与 --lan 一起使用".into());
        }
        if opts.workspace_roots.as_ref().is_some_and(|r| !r.is_empty()) {
            return Err(
                "--allow-external-files 不能与 --workspace 或 CODEXLY_WORKSPACE 同时使用".into(),
            );
        }
    }
    if !lan && opts.session_ttl.is_some() {
        return Err("--session-ttl 只能与 --lan 一起使用".into());
    }
    if let Some(code) = &opts.lan_password {
        if !lan {
            return Err("--lan-password 只能与 --lan 一起使用".into());
        }
        password(code)?;
    }
    if lan {
        // 兼容旧命令和登录项，不能把旧的 LAN 域名授权带到免配对端口。
        if opts.allowed_hosts.take().is_some() && mode != Mode::Managed {
            eprintln!(
                "[提示] --lan 已忽略 --allowed-host 和 CODEXLY_ALLOWED_HOSTS，局域网端口接受任意有效域名，仍需配对。"
            );
        }
    } else if let Some(hosts) = &mut opts.allowed_hosts {
        for host in hosts {
            *host = domain(host)?;
        }
    }
    let duration = opts.session_ttl.as_deref().map(ttl).transpose()?;
    let generated = lan && opts.lan_password.is_none();
    if generated {
        // 前台保留 16 字节的短配对码。登录项使用 24 字节，并满足旧版固定密码规则。
        let mut bytes = [0; 24];
        let (prefix, length) = if mode == Mode::Enable {
            ("Aa1_", 24)
        } else {
            ("", 16)
        };
        getrandom::fill(&mut bytes[..length]).map_err(|_| "无法生成 LAN 配对码")?;
        opts.lan_password = Some(format!(
            "{prefix}{}",
            URL_SAFE_NO_PAD.encode(&bytes[..length])
        ));
    }
    Ok(Parsed {
        options: opts,
        now,
        generated,
        duration,
    })
}

pub fn options(mode: Mode, args: &[String], saved: Option<Value>) -> Result<Parsed, String> {
    let mut environment = HashMap::new();
    if matches!(mode, Mode::Start | Mode::Enable) {
        for key in [
            "CODEXLY_PORT",
            "CODEXLY_LAN_PASSWORD",
            "CODEXLY_SESSION_TTL",
            "CODEXLY_WORKSPACE",
            "CODEXLY_ALLOWED_HOSTS",
        ] {
            if let Some(value) = std::env::var_os(key) {
                environment.insert(
                    key.to_string(),
                    value.into_string().map_err(|_| "启动环境编码无效")?,
                );
            }
        }
    }
    parse(Input {
        mode,
        args: args.to_vec(),
        environment,
        saved: saved
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| "自启动配置无效")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn durations_preserve_safe_milliseconds() {
        for (s, ms) in [
            ("1ms", 1),
            ("59s", 59_000),
            ("1m", 60_000),
            ("12h", 43_200_000),
            ("181d", 15_638_400_000),
            ("9007199254740991ms", 9_007_199_254_740_991),
        ] {
            assert_eq!(ttl(s), Ok(ms));
        }
        for s in [
            "0ms",
            "1.5h",
            "1w",
            "999999999999999999999d",
            " 1h",
            "9007199254740992ms",
            "+2s",
        ] {
            assert!(ttl(s).is_err(), "{s}");
        }
    }

    #[test]
    fn password_strength_matches_v1() {
        for value in [
            "Strong-Lan_Pass9!",
            "PasswordWithoutSymbol9",
            &format!("Aa1{}", "a".repeat(125)),
        ] {
            password(value).unwrap();
        }
        for value in [
            "Short1!a",
            "lowercase-password9!",
            "UPPERCASE-PASSWORD9!",
            "Password-Without-Digit!",
            &format!("Aa1{}", "a".repeat(126)),
        ] {
            assert!(password(value).is_err());
        }
    }

    #[test]
    fn proxy_domains_are_exact() {
        assert_eq!(domain("Bücher.Example").unwrap(), "xn--bcher-kva.example");
        for value in [
            "*.example.com",
            "https://code.example.com",
            "code.example.com:443",
            "127.0.0.1",
            "127.1",
            "bad..example.com",
            "a/b",
            "a@b",
            "a#b",
            "-bad.example",
            "a.b.",
        ] {
            assert!(domain(value).is_err(), "{value}");
        }
    }

    fn resolve(value: Value) -> Value {
        let parsed = parse(serde_json::from_value(value).unwrap()).unwrap();
        let mut options = json!(parsed.options);
        options.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        json!({"options":options,"generated":parsed.generated})
    }

    #[test]
    fn generated_codes_are_distinct_and_only_foreground_codes_are_short() {
        let start = || {
            resolve(json!({"mode":"start","args":["--lan"]}))["options"]["lanPassword"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let first = start();
        assert_eq!(first.len(), 22);
        assert_ne!(first, start());
        let registered = resolve(json!({"mode":"enable","args":["--lan","--now"]}));
        let saved = &registered["options"];
        let code = saved["lanPassword"].as_str().unwrap();
        password(code).unwrap();
        assert_eq!(code.len(), 36);
        let managed = resolve(
            json!({"mode":"managed","saved":saved,"environment":{"CODEXLY_PORT":"4000","CODEXLY_LAN_PASSWORD":"bad"}}),
        );
        assert_eq!(managed["options"], *saved);
        assert_eq!(managed["generated"], false);
        assert_eq!(managed["options"]["noOpen"], true);
    }

    #[test]
    fn explicit_values_replace_environment_lists_and_invalid_defaults() {
        let result = resolve(
            json!({"mode":"start","args":["--port","1234","--allowed-host","A.example","--allowed-host","b.example","--workspace","/work"],
            "environment":{"CODEXLY_ALLOWED_HOSTS":"*.example","CODEXLY_PORT":"invalid","CODEXLY_WORKSPACE":"/old"}}),
        );
        assert_eq!(
            result["options"],
            json!({"port":1234,"allowedHosts":["a.example","b.example"],"workspaceRoots":["/work"]})
        );
    }

    #[test]
    fn lan_discards_host_lists_from_environment_and_legacy_login_settings() {
        let registered = resolve(json!({
            "mode":"enable", "args":["--lan"],
            "environment":{"CODEXLY_ALLOWED_HOSTS":"old.example"}
        }));
        let mut saved = registered["options"].clone();
        assert!(saved.get("allowedHosts").is_none());
        saved["allowedHosts"] = json!(["old.example"]);
        let managed = resolve(json!({"mode":"managed", "saved":saved}));
        assert_eq!(managed["options"], registered["options"]);
    }
}
