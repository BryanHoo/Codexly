//! Web 与 CLI 共享版本检查。元数据固定优先读取官方源，包体下载测速不能改变版本选择。
use reqwest::Client;
use semver::Version;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

pub struct Sources {
    pub registries: [String; 2],
    pub changelog: String,
}

impl Default for Sources {
    fn default() -> Self {
        Self {
            registries: codexly_service::npm_registry::REGISTRIES.map(String::from),
            changelog: "https://raw.githubusercontent.com/BryanHoo/Codexly/v".into(),
        }
    }
}

pub fn app_version() -> Result<Version, &'static str> {
    let manifest: Value = serde_json::from_str(include_str!("../../../package.json"))
        .map_err(|_| "Invalid package manifest")?;
    parse(manifest["version"].as_str().unwrap_or_default()).ok_or("Invalid package version")
}

pub fn parse(value: &str) -> Option<Version> {
    (value.len() <= 256)
        .then(|| Version::parse(value).ok())
        .flatten()
}

pub fn client() -> Option<Client> {
    Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Codexly")
        .build()
        .ok()
}

// 限制实际接收的字节数，也覆盖没有 Content-Length 的分块响应。
async fn body(mut response: reqwest::Response, limit: usize) -> Option<Vec<u8>> {
    if !response.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > limit - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

async fn latest(client: &Client, sources: &Sources, current: &Version) -> Option<Version> {
    for (index, registry) in sources.registries.iter().enumerate() {
        let url = format!("{registry}/-/package/%40bryanhu%2Fcodexly/dist-tags");
        let Ok(response) = client
            .get(url)
            .header("accept", "application/json")
            .send()
            .await
        else {
            continue;
        };
        // v0.1.0 发布前，只有备用源同样报告包尚未发布时才把首版视为当前版本。
        if index == 1
            && matches!(response.status().as_u16(), 401 | 404)
            && *current == Version::new(0, 1, 0)
        {
            return Some(current.clone());
        }
        if let Some(bytes) = body(response, 64 * 1024).await
            && let Ok(data) = serde_json::from_slice::<Value>(&bytes)
            && let Some(version) = data["latest"].as_str().and_then(parse)
        {
            return Some(version);
        }
    }
    None
}

fn notes(text: &str, version: &Version) -> Option<String> {
    let heading = format!("## [{version}]");
    let mut lines = text.lines();
    lines.find(|line| line.starts_with(&heading))?;
    let mut result = String::new();
    for line in lines {
        if line
            .strip_prefix("## [")
            .and_then(|s| s.find(']'))
            .is_some_and(|i| i > 0)
        {
            break;
        }
        result.push_str(line);
        result.push('\n');
    }
    let result = result.trim();
    (!result.is_empty()).then(|| {
        result[..result.floor_char_boundary(32 * 1024)]
            .trim_end()
            .to_owned()
    })
}

pub async fn remote_notes(client: &Client, source: &str, version: &Version) -> Option<String> {
    let response = client
        .get(format!("{source}{version}/CHANGELOG.md"))
        .header("accept", "text/markdown")
        .send()
        .await
        .ok()?;
    let bytes = body(response, 2 * 1024 * 1024).await?;
    notes(std::str::from_utf8(&bytes).ok()?, version)
}

pub async fn check(
    current: &Version,
    sources: &Sources,
    previous: Option<&Value>,
    startup: bool,
) -> Value {
    let client = client();
    let latest = match &client {
        Some(c) => latest(c, sources, current).await,
        None => None,
    };
    let available = latest
        .as_ref()
        .is_some_and(|v| v.cmp_precedence(current).is_gt());
    let status = if available {
        "available"
    } else if latest.is_some() {
        "current"
    } else {
        "check-failed"
    };
    let release_notes = match (&client, &latest) {
        _ if startup => None,
        (Some(client), Some(version)) if available => {
            // 同一版本的成功摘要跨刷新复用，网络失败时允许下次读取重试。
            if let Some(old) = previous
                && old["latestVersion"] == version.to_string()
                && let Some(text) = old["releaseNotes"].as_str()
            {
                Some(text.to_owned())
            } else {
                remote_notes(client, &sources.changelog, version).await
            }
        }
        _ => notes(include_str!("../../../CHANGELOG.md"), current),
    };
    json!({"appVersion":current.to_string(),"latestVersion":latest.map(|v|v.to_string()),
        "status":status,"releaseNotes":release_notes,"updateAvailable":available})
}

// 安装必须重新读取可信源。页面检查后若又有发布，沿用旧行为安装核实过的最新版。
pub async fn resolve(
    current: &Version,
    requested: &str,
    sources: &Sources,
) -> Result<String, &'static str> {
    let version = parse(requested).ok_or("INVALID_REQUEST")?;
    if !version.cmp_precedence(current).is_gt() {
        return Err("UPDATE_NOT_AVAILABLE");
    }
    let client = client().ok_or("UPDATE_CHECK_FAILED")?;
    let latest = latest(&client, sources, current)
        .await
        .ok_or("UPDATE_CHECK_FAILED")?;
    if version.cmp_precedence(&latest).is_gt() {
        return Err("UPDATE_NOT_AVAILABLE");
    }
    Ok(latest.to_string())
}

// 从正在运行的二进制反推本次安装的前缀，不能把 npx 缓存或项目 node_modules 当成全局安装。
pub fn installation<'a>(exe: &'a Path, current: &Version) -> Option<(&'a Path, &'a Path)> {
    let dist = exe.parent()?;
    let root = dist.parent()?;
    if !exe.is_absolute()
        || !dist.ends_with("dist")
        || !root.ends_with("node_modules/@bryanhu/codexly")
        || root.iter().any(|part| {
            ["_npx", "_pnpx", "dlx"]
                .iter()
                .any(|s| part.eq_ignore_ascii_case(s))
        })
    {
        return None;
    }
    let parent = root.ancestors().nth(3)?;
    let prefix = if cfg!(windows) {
        if !parent.join("codexly.cmd").is_file() {
            return None;
        }
        parent
    } else {
        if !parent.ends_with("lib") {
            return None;
        }
        parent.parent()?
    };
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(root.join("package.json")).ok()?).ok()?;
    if manifest["name"] != "@bryanhu/codexly"
        || manifest["version"] != current.to_string()
        || !dist.join("cli.js").is_file()
    {
        return None;
    }
    Some((root, prefix))
}

pub fn release_build() -> bool {
    option_env!("CODEXLY_RELEASE_BUILD") == Some("1")
}

pub async fn startup() -> Result<Value, &'static str> {
    let current = app_version()?;
    // 发行标志由构建产物固定，运行时环境变量不能开启工作区自动检查。
    if !release_build()
        || !std::env::current_exe().is_ok_and(|exe| installation(&exe, &current).is_some())
    {
        return Ok(json!({"status":"current","latestVersion":null}));
    }
    Ok(check(&current, &Sources::default(), None, true).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updates::read;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
        time::timeout,
    };

    struct Registry(TcpListener);
    impl Registry {
        async fn new() -> Self {
            Self(TcpListener::bind("127.0.0.1:0").await.unwrap())
        }
        fn sources(&self) -> Sources {
            let root = format!("http://{}", self.0.local_addr().unwrap());
            Sources {
                registries: [format!("{root}/npm"), format!("{root}/mirror")],
                changelog: format!("{root}/v"),
            }
        }
        async fn request(&self, path: &str) -> tokio::net::TcpStream {
            let (mut socket, _) = timeout(Duration::from_secs(3), self.0.accept())
                .await
                .unwrap()
                .unwrap();
            let mut reader = BufReader::new(&mut socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
            }
            assert!(
                headers.starts_with(&format!("GET /{path} HTTP/1.1")),
                "{headers}"
            );
            assert!(headers.contains("user-agent: Codexly"));
            socket
        }
        async fn reply(&self, path: &str, status: u16, body: &str) {
            let mut socket = self.request(path).await;
            let response = format!(
                "HTTP/1.1 {status} Reply\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    }
    const NPM: &str = "npm/-/package/%40bryanhu%2Fcodexly/dist-tags";
    const MIRROR: &str = "mirror/-/package/%40bryanhu%2Fcodexly/dist-tags";

    #[test]
    fn semantic_versions_compare_without_js_precision_loss() {
        for (a, b) in [
            ("9007199254740993.0.0", "9007199254740992.0.0"),
            ("1.4.0-beta.10", "1.4.0-beta.2"),
        ] {
            assert!(parse(a).unwrap().cmp_precedence(&parse(b).unwrap()).is_gt());
        }
        assert!(parse("1.4.0-beta.01").is_none());
        assert!(
            parse("1.0.0+1")
                .unwrap()
                .cmp_precedence(&parse("1.0.0+2").unwrap())
                .is_eq()
        );
        let text = format!("## [1.2.3]\r\n{}\r\n## [1.0.0]\nother", "中".repeat(12_000));
        assert_eq!(notes(&text, &Version::new(1, 2, 3)).unwrap().len(), 32766);
    }

    #[tokio::test]
    async fn install_rechecks_and_only_uses_verified_latest() {
        let registry = Registry::new().await;
        let current = Version::new(1, 3, 0);
        let sources = registry.sources();
        for (version, expected) in [
            ("1.4.0", Ok("1.5.0".to_owned())),
            ("1.6.0", Err("UPDATE_NOT_AVAILABLE")),
        ] {
            let (result, ()) = tokio::join!(
                resolve(&current, version, &sources),
                registry.reply(NPM, 200, r#"{"latest":"1.5.0"}"#)
            );
            assert_eq!(result, expected);
        }
        assert_eq!(
            resolve(&current, "1.3.0+build", &sources)
                .await
                .unwrap_err(),
            "UPDATE_NOT_AVAILABLE"
        );
        assert_eq!(
            resolve(&current, "../bad", &sources).await.unwrap_err(),
            "INVALID_REQUEST"
        );
    }

    #[tokio::test]
    async fn offline_checks_retry_and_notes_are_version_scoped() {
        let registry = Registry::new().await;
        let cache = Default::default();
        let check = |refresh| read(std::sync::Arc::clone(&cache), refresh, registry.sources());
        let (result, concurrent, ()) = tokio::join!(
            check(false),
            timeout(Duration::from_secs(3), check(true)),
            async {
                registry.reply(NPM, 503, "").await;
                registry.reply(MIRROR, 404, "").await;
            }
        );
        let info = result.unwrap().0;
        assert_eq!(concurrent.unwrap().unwrap().0, info);
        assert_eq!(info["status"], "check-failed");
        assert!(info["latestVersion"].is_null());
        assert!(info["releaseNotes"].as_str().unwrap().starts_with("### "));
        let (result, ()) = tokio::join!(check(false), async {
            registry.reply(NPM, 200, r#"{"latest":"bad"}"#).await;
            registry.reply(MIRROR, 200, r#"{"latest":"999.0.0"}"#).await;
            registry.reply("v999.0.0/CHANGELOG.md", 503, "").await;
        });
        let info = result.unwrap().0;
        assert_eq!(info["status"], "available");
        assert!(info["releaseNotes"].is_null());
        let (result, ()) = tokio::join!(
            check(false),
            registry.reply(
                "v999.0.0/CHANGELOG.md",
                200,
                "## [999.0.0] - date\r\n\r\n### Added\r\n\r\n- 更新\r\n## [1.0.0]\n旧"
            )
        );
        assert_eq!(result.unwrap().0["releaseNotes"], "### Added\n\n- 更新");
        let (result, ()) = tokio::join!(
            check(true),
            registry.reply(NPM, 200, r#"{"latest":"999.0.0"}"#)
        );
        assert_eq!(result.unwrap().0["releaseNotes"], "### Added\n\n- 更新");
    }

    #[tokio::test]
    async fn cancelled_caller_does_not_cancel_the_shared_check() {
        let registry = Registry::new().await;
        let cache = Default::default();
        let check = || read(std::sync::Arc::clone(&cache), false, registry.sources());
        let first = tokio::spawn(check());
        let mut socket = registry.request(NPM).await;
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 18\r\nConnection: close\r\n\r\n{\"latest\":\"0.0.1\"}").await.unwrap();
        drop(socket);
        let info = timeout(Duration::from_secs(3), check())
            .await
            .unwrap()
            .unwrap()
            .0;
        assert_eq!(info["status"], "current");
        assert_eq!(info["updateAvailable"], false);
        assert_eq!(check().await.unwrap().0, info);
    }

    #[tokio::test]
    async fn unpublished_first_version_is_current() {
        let registry = Registry::new().await;
        let current = Version::new(0, 1, 0);
        let sources = registry.sources();
        for status in [401, 404] {
            let (info, ()) = tokio::join!(check(&current, &sources, None, false), async {
                registry.reply(NPM, status, "").await;
                registry.reply(MIRROR, status, "").await;
            });
            assert_eq!(info["status"], "current");
            assert_eq!(info["latestVersion"], "0.1.0");
        }
    }
    #[test]
    fn only_the_matching_global_install_can_be_replaced() {
        let temp = tempfile::tempdir().unwrap();
        let current = Version::new(1, 2, 3);
        for (name, allowed) in [
            ("node with spaces", true),
            ("_npx/cache", false),
            ("dlx/cache", false),
        ] {
            let prefix = temp.path().join(name);
            let parent = if cfg!(windows) {
                prefix.clone()
            } else {
                prefix.join("lib")
            };
            let root = parent.join("node_modules/@bryanhu/codexly");
            let dist = root.join("dist");
            std::fs::create_dir_all(&dist).unwrap();
            std::fs::write(prefix.join("codexly.cmd"), "").unwrap();
            std::fs::write(dist.join("cli.js"), "").unwrap();
            std::fs::write(
                root.join("package.json"),
                r#"{"name":"@bryanhu/codexly","version":"1.2.3"}"#,
            )
            .unwrap();
            let exe = dist.join("server");
            assert_eq!(
                installation(&exe, &current),
                allowed.then_some((root.as_path(), prefix.as_path()))
            );
            assert!(installation(&exe, &Version::new(1, 2, 4)).is_none());
        }
    }
}
