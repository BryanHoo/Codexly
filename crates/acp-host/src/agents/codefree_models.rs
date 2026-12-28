use super::*;
use codefree::ENGINE;
use regex::Regex;
use std::{
    collections::VecDeque,
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub(super) fn home(record: &Value) -> Result<PathBuf> {
    native::variable(record, "OPENCODE_TEST_HOME")
        .or_else(|| native::variable(record, "HOME"))
        .map(PathBuf::from)
        .or_else(std::env::home_dir)
        .map(|p| p.join(".codefree-o"))
        .ok_or(FAILED)
}

pub(super) fn configs(record: &Value, base: &Path) -> Vec<PathBuf> {
    let dir = base.join(".config");
    let mut files = vec![
        dir.join("config.json"),
        dir.join("codefree.jsonc"),
        dir.join("codefree.json"),
        dir.join("opencode.json"),
        dir.join("opencode.jsonc"),
    ];
    files.extend(native::variable(record, "OPENCODE_CONFIG").map(PathBuf::from));
    // CodeFree O 1.13 的工作目录与自定义目录使用同一覆盖顺序，和全局目录不同。
    // 保留相对路径，配置读取与快照校验都在实际会话目录下解析。
    let names = [
        "codefree.json",
        "codefree.jsonc",
        "opencode.json",
        "opencode.jsonc",
    ];
    if !native::variable(record, "OPENCODE_DISABLE_PROJECT_CONFIG")
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
    {
        files.extend(names.map(PathBuf::from));
    }
    if let Some(dir) = native::variable(record, "OPENCODE_CONFIG_DIR").map(PathBuf::from) {
        files.extend(names.map(|name| dir.join(name)));
    }
    files
}

pub(super) fn parse_config(text: &str) -> Result<Value> {
    // JSON5 解析器递归处理容器。忽略字符串和注释里的括号，在反序列化前限制实际嵌套深度。
    static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?s)"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|//[^\r\n\x{2028}\x{2029}]*|/\*.*?\*/|[\[\]{}]"#).unwrap()
    });
    let mut depth = 0;
    for token in TOKENS.find_iter(text) {
        match token.as_str() {
            "[" | "{" => depth += 1,
            "]" | "}" => depth -= 1,
            _ => continue,
        }
        if !(0..=64).contains(&depth) {
            return Err(FAILED);
        }
    }
    json5::from_str(text).map_err(|_| FAILED)
}

fn select(text: &str, model: &mut Option<String>) -> Result<()> {
    if text.trim().is_empty() {
        return Ok(());
    }
    let config = parse_config(text)?;
    if let Some(value) = config["model"].as_str() {
        if value.encode_utf16().count() > 16384 {
            return Err(FAILED);
        }
        *model = Some(value.to_owned());
    }
    Ok(())
}

pub(super) async fn native_model(record: &Value, cwd: &Path) -> Result<Option<String>> {
    let paths = configs(record, &home(record)?)
        .into_iter()
        .map(|p| cwd.join(p))
        .collect::<Vec<_>>();
    let inline = native::variable(record, "OPENCODE_CONFIG_CONTENT");
    spawn_blocking(move || {
        // 原生配置按 CLI 的覆盖顺序读取，最后应用内联选项。损坏时不能带旧供应商继续启动。
        let mut model = None;
        for path in paths {
            if let Some(text) = native::read(&path)? {
                select(&text, &mut model)?;
            }
        }
        if let Some(text) = inline {
            select(&text, &mut model)?;
        }
        Ok(model.filter(|s| s.find('/').is_some_and(|n| n > 0)))
    })
    .await
    .map_err(|_| FAILED)?
}

fn parse(text: &str, saved: &Value) -> Option<Value> {
    static MODEL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?-u)^[\w.-]+/([\w][\w./:@+-]{0,1023})$").unwrap());
    let mut seen = BTreeSet::new();
    let mut options = Vec::new();
    for value in text.lines().map(str::trim) {
        if value.len() <= 16384
            && let Some(captures) = MODEL.captures(value)
            && seen.insert(value)
        {
            options.push(json!({"value":value,"name":&captures[1]}));
        }
    }
    if options.is_empty() {
        return None;
    }
    let current = saved["values"]["model"]
        .as_str()
        .filter(|s| seen.contains(s))
        .unwrap_or("");
    let values = if current.is_empty() {
        json!({})
    } else {
        json!({"model":current})
    };
    Some(
        json!({"configOptions":[{"id":"model","name":"模型","category":"model","type":"select","currentValue":current,"options":options}],"values":values}),
    )
}

async fn catalog(record: &Value, cwd: &Path, saved: &Value) -> Option<Value> {
    let command = Path::new(record["command"].as_str()?);
    let args = record["args"].as_array()?;
    // 只有独立包的入口约定了 models 子命令，第三方包装器直接走标准会话。
    let managed = args.len() == 1
        && args[0]
            .as_str()
            .is_some_and(|s| Path::new(s).ends_with("@bryanhu/codefree-o-acp/dist/cli.js"));
    if !managed && command.file_name()? != "codefree-o-acp" {
        return None;
    }
    let mut cmd = Command::new(command);
    cmd.args(args.iter().filter_map(Value::as_str))
        .arg("models");
    let mut process =
        connection::spawn(cmd, record, cwd, &discovery::directories().await, false).ok()?;
    let child = process.child().ok()?;
    drop(child.stdin.take());
    let output = async {
        const LIMIT: u64 = 128 * 1024;
        let mut text = String::new();
        child
            .stdout
            .take()?
            .take(LIMIT + 1)
            .read_to_string(&mut text)
            .await
            .ok()?;
        if text.len() as u64 > LIMIT || !child.wait().await.ok()?.success() {
            return None;
        }
        parse(&text, saved)
    };
    let page = timeout(Duration::from_secs(5), output).await.ok().flatten();
    process.shutdown().await;
    page
}

struct Cached {
    key: String,
    commands: bool,
    at: Instant,
    page: Value,
}

#[derive(Default)]
pub(super) struct Models {
    lookup: Mutex<()>,
    cache: RefCell<VecDeque<Cached>>,
}

impl Models {
    fn get(&self, key: &str, commands: bool) -> Option<Value> {
        self.cache
            .borrow()
            .iter()
            .find(|item| {
                item.key == key
                    && item.commands == commands
                    && item.at.elapsed() < Duration::from_secs(120)
            })
            .map(|item| item.page.clone())
    }

    fn remember(&self, key: String, commands: bool, page: &Value) {
        if !serde_json::to_vec(page).is_ok_and(|bytes| bytes.len() <= 2 * 1024 * 1024) {
            return;
        }
        let mut cache = self.cache.borrow_mut();
        cache.retain(|item| {
            item.at.elapsed() < Duration::from_secs(120)
                && (item.key != key || item.commands != commands)
        });
        if cache.len() >= 12 {
            cache.pop_front();
        }
        cache.push_back(Cached {
            key,
            commands,
            at: Instant::now(),
            page: page.clone(),
        });
    }
}

impl Catalog {
    pub(super) async fn codefree_preview(
        &self,
        host: &Host,
        cwd: &Path,
        commands: bool,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        // 目录读取独立于完整 ACP 预热，不能让只打开模型下拉框的请求排在慢握手之后。
        if !commands {
            let lookup = async {
                let _guard = self.models.lookup.lock().await;
                let (stored, saved, revision) = self.source_at(ENGINE, Some(cwd)).await?;
                if let Some(page) = self.models.get(&revision.key, false) {
                    return Ok(Some(page));
                }
                let active = release::active(stored, self.selected.get(ENGINE).map(AsRef::as_ref));
                if let Some(page) = catalog(&active, cwd, &saved).await {
                    if self.source_at(ENGINE, Some(cwd)).await?.2 != revision {
                        return Err(FAILED);
                    }
                    self.models.remember(revision.key, false, &page);
                    return Ok(Some(page));
                }
                Ok(None)
            };
            let cached = tokio::select! {
                biased;
                _=cancel.cancelled()=>return Err(FAILED),
                result=lookup=>result?,
            };
            if let Some(page) = cached {
                return Ok(page);
            }
        }
        // 目录不可用时复用包含命令的完整默认预览。显式草稿永远不进入此缓存。
        self.cancel_config_probe(ENGINE);
        let _guard = self.identity_lock(ENGINE, cancel).await?;
        let mut stored = self.stored(ENGINE).await?;
        if stored["enabled"] != true {
            return Err(FAILED);
        }
        let record = self
            .launch_record(host, ENGINE, &mut stored, cancel)
            .await?;
        let load = async {
            let (current, saved, revision) = self.source_at(ENGINE, Some(cwd)).await?;
            if stored != current {
                return Err(FAILED);
            }
            if let Some(page) = self.models.get(&revision.key, true) {
                return Ok(page);
            }
            let params = json!({"values":{},"includeCommands":true});
            let page =
                connection::preview(host, cwd, ENGINE, &record, cwd, &saved, &params).await?;
            if self.source_at(ENGINE, Some(cwd)).await?.2 != revision {
                return Err(FAILED);
            }
            self.models.remember(revision.key, true, &page);
            Ok(page)
        };
        tokio::select! {biased;_=cancel.cancelled()=>Err(FAILED),result=load=>result}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn codefree_models_config_priority_and_depth_limit() {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join(".codefree-o/.config");
        fs::create_dir_all(&config).unwrap();
        fs::write(config.join("config.json"), r#"{"model":"default/m"}"#).unwrap();
        fs::write(root.path().join("override.json"), "{ model: 'override/m' }").unwrap();
        let mut record = json!({"env":{"OPENCODE_TEST_HOME":root.path(),"OPENCODE_CONFIG":"override.json","OPENCODE_CONFIG_DIR":"project","OPENCODE_CONFIG_CONTENT":"{model:'inline/m'}"}});
        assert_eq!(
            native_model(&record, root.path()).await.unwrap().as_deref(),
            Some("inline/m")
        );
        record["env"]["OPENCODE_CONFIG_CONTENT"] = json!("");
        assert_eq!(
            native_model(&record, root.path()).await.unwrap().as_deref(),
            Some("override/m")
        );
        fs::create_dir(root.path().join("project")).unwrap();
        fs::write(
            root.path().join("project/codefree.jsonc"),
            "{ model: 'custom/m' }",
        )
        .unwrap();
        assert_eq!(
            native_model(&record, root.path()).await.unwrap().as_deref(),
            Some("custom/m")
        );
        let last = root.path().join("project/opencode.jsonc");
        fs::write(&last, "{ /* [ */ model: 'project/nested/m', note:'}', }").unwrap();
        assert_eq!(
            native_model(&record, root.path()).await.unwrap().as_deref(),
            Some("project/nested/m")
        );
        fs::write(
            root.path().join("codefree.json"),
            "{ model: 'workspace/m' }",
        )
        .unwrap();
        record["env"]
            .as_object_mut()
            .unwrap()
            .remove("OPENCODE_CONFIG_DIR");
        assert_eq!(
            native_model(&record, root.path()).await.unwrap().as_deref(),
            Some("workspace/m")
        );
        record["env"]["OPENCODE_DISABLE_PROJECT_CONFIG"] = json!("true");
        assert_eq!(
            native_model(&record, root.path()).await.unwrap().as_deref(),
            Some("override/m")
        );
        record["env"]["OPENCODE_CONFIG_DIR"] = json!("project");
        fs::write(&last, format!("{}{}", "[".repeat(100), "]".repeat(100))).unwrap();
        assert!(native_model(&record, root.path()).await.is_err());
    }
}
