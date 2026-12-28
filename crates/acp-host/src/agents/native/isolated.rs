use super::*;
use rusqlite::{Connection, OpenFlags};
use tempfile::TempDir;

pub(in crate::agents) struct Home {
    temp: TempDir,
    original: PathBuf,
    database: PathBuf,
}

fn database(home: &Path, doc: &DocumentMut, record: &Value) -> Result<PathBuf> {
    let dir = match variable(record, "CODEX_SQLITE_HOME") {
        Some(path) => home.join(path),
        None => match doc.get("sqlite_home") {
            Some(path) => home.join(path.as_str().ok_or(FAILED)?),
            None => home.to_owned(),
        },
    };
    Ok(dir.join("state_5.sqlite"))
}

fn link(source: &Path, destination: &Path, directory: bool) -> io::Result<()> {
    #[cfg(unix)]
    {
        let _ = directory;
        std::os::unix::fs::symlink(source, destination)
    }
    #[cfg(windows)]
    if directory {
        std::os::windows::fs::symlink_dir(source, destination)
    } else {
        std::os::windows::fs::symlink_file(source, destination)
    }
}

// 同名表会被 Codex 深合并。仅隔离配置和认证，原生会话、索引及规则始终指向同一份数据。
pub(super) fn create(
    mut doc: DocumentMut,
    launch: &mut Value,
    target: &str,
    provider: &Value,
) -> Result<Home> {
    let original = path("codex", launch)?.parent().ok_or(FAILED)?.to_owned();
    let database = database(&original, &doc, launch)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix("codexly-route-");
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    let temp = builder.tempdir().map_err(|_| FAILED)?;
    let home = temp.path();
    for name in [
        "sessions",
        "archived_sessions",
        "thread-writer-locks",
        "skills",
        "rules",
        "memories",
    ] {
        let source = original.join(name);
        // 隔离的适配器也必须与其他进程竞争同一份原生写锁。
        if matches!(
            name,
            "sessions" | "archived_sessions" | "thread-writer-locks"
        ) {
            let mut dir = fs::DirBuilder::new();
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut dir, 0o700);
            dir.recursive(true).create(&source).map_err(|_| FAILED)?;
        } else if !source.is_dir() {
            continue;
        }
        link(&source, &home.join(name), true).map_err(|_| FAILED)?;
    }
    for name in ["AGENTS.md", "AGENTS.override.md"] {
        let source = original.join(name);
        if source.is_file() {
            link(&source, &home.join(name), false).map_err(|_| FAILED)?;
        }
    }
    let sqlite = database.parent().and_then(Path::to_str).ok_or(FAILED)?;
    doc["sqlite_home"] = value(sqlite);
    doc["model_provider"] = value(target);
    doc.remove("model_providers");
    if let Some(profiles) = doc.get_mut("profiles") {
        for (_, p) in profiles.as_table_like_mut().ok_or(FAILED)?.iter_mut() {
            let p = p.as_table_like_mut().ok_or(FAILED)?;
            p.remove("model_provider");
            p.remove("openai_base_url");
        }
    }
    if target == "openai" {
        // 内置供应商不能重定义。只接受当前网关明确指定的密钥，不能回退到全局 OAuth 或丢弃自定义头。
        if provider.get("env_http_headers").is_some() {
            return Err(FAILED);
        }
        let key = variable(launch, provider["env_key"].as_str().ok_or(FAILED)?).ok_or(FAILED)?;
        doc["openai_base_url"] = value(provider["base_url"].as_str().ok_or(FAILED)?);
        doc["cli_auth_credentials_store"] = value("file");
        let mut auth = atomic_file::create(home).map_err(|_| FAILED)?;
        serde_json::to_writer(&mut auth, &json!({"OPENAI_API_KEY":key})).map_err(|_| FAILED)?;
        atomic_file::publish(auth, &home.join("auth.json")).map_err(|_| FAILED)?;
        for key in ["CODEX_API_KEY", "OPENAI_API_KEY", "CODEXLY_PROVIDER_TOKEN"] {
            launch["env"][key] = Value::Null;
        }
    } else {
        let mut table = Table::new();
        for (key, v) in provider.as_object().ok_or(FAILED)? {
            table[key] = match v {
                Value::String(s) => value(s.as_str()),
                Value::Bool(b) => value(*b),
                Value::Object(headers) if key == "env_http_headers" => {
                    let mut fields = Table::new();
                    for (name, var) in headers {
                        fields[name] = value(var.as_str().ok_or(FAILED)?);
                    }
                    Item::Table(fields)
                }
                _ => return Err(FAILED),
            };
        }
        let mut providers = Table::new();
        providers[target] = Item::Table(table);
        doc["model_providers"] = Item::Table(providers);
        let auth = original.join("auth.json");
        if provider["requires_openai_auth"] == true && auth.is_file() {
            link(&auth, &home.join("auth.json"), false).map_err(|_| FAILED)?;
        }
    }
    fs::write(home.join("config.toml"), doc.to_string()).map_err(|_| FAILED)?;
    launch["env"]["CODEX_HOME"] = json!(home);
    launch["env"]["CODEX_SQLITE_HOME"] = json!(sqlite);
    Ok(Home {
        temp,
        original,
        database,
    })
}

impl Home {
    pub(in crate::agents) async fn finish(self) {
        // 子进程退出后再校正其派生线程。异常中断时由下次冷恢复按会话补做。
        let _ = spawn_blocking(move || {
            if let Some(name) = self.temp.path().file_name().and_then(|n| n.to_str()) {
                let _ = repair(&self.original, &self.database, None, name);
            }
        })
        .await;
    }
}

pub(in crate::agents) async fn prepare(record: &Value, id: &str) {
    if Uuid::parse_str(id).is_err() {
        return;
    }
    let record = record.clone();
    let id = id.to_owned();
    let _ = spawn_blocking(move || -> Result<()> {
        let config = path("codex", &record)?;
        let home = config.parent().ok_or(FAILED)?;
        let doc = read(&config)?
            .unwrap_or_default()
            .parse()
            .map_err(|_| FAILED)?;
        let db = database(home, &doc, &record)?;
        repair(home, &db, Some(&id), "").map_err(|_| FAILED)
    })
    .await;
}

fn repair(home: &Path, db: &Path, session: Option<&str>, name: &str) -> rusqlite::Result<()> {
    if !fs::symlink_metadata(db).is_ok_and(|m| m.is_file()) {
        return Ok(());
    }
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(std::time::Duration::from_millis(100))?;
    let (query, param) = match session {
        Some(id) => ("SELECT id,rollout_path FROM threads WHERE id=?1", id),
        None => (
            "SELECT id,rollout_path FROM threads WHERE instr(rollout_path,?1)>0",
            name,
        ),
    };
    let rows = conn
        .prepare(query)?
        .query_map([param], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(conn);
    for (id, old) in rows {
        let Some(stable) = stable_path(home, &old, &id, name) else {
            continue;
        };
        // 文件核验后再次比对旧路径，避免覆盖并发归档或其他宿主的修复。
        let writer = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        writer.busy_timeout(std::time::Duration::from_millis(100))?;
        writer.execute(
            "UPDATE threads SET rollout_path=?1 WHERE id=?2 AND rollout_path=?3",
            [&stable, &id, &old],
        )?;
    }
    Ok(())
}

fn stable_path(home: &Path, old: &str, id: &str, name: &str) -> Option<String> {
    use regex::Regex;
    static PATH: OnceLock<Regex> = OnceLock::new();
    static META: OnceLock<Regex> = OnceLock::new();
    if !Path::new(old).is_absolute() || Uuid::parse_str(id).is_err() {
        return None;
    }
    let pattern=PATH.get_or_init(||Regex::new(r"[\\/](codexly-route-[A-Za-z0-9]{6})[\\/]((?:sessions[\\/][0-9]{4}[\\/][0-9]{2}[\\/][0-9]{2}|archived_sessions)[\\/]rollout-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-([a-f0-9-]{36})\.jsonl)$").unwrap());
    let groups = pattern.captures(old)?;
    if (!name.is_empty() && &groups[1] != name) || &groups[3] != id {
        return None;
    }
    let file = home.join(&groups[2]);
    if !fs::symlink_metadata(&file).ok()?.is_file() {
        return None;
    }
    let mut prefix = Vec::new();
    fs::File::open(&file)
        .ok()?
        .take(1024)
        .read_to_end(&mut prefix)
        .ok()?;
    let text = String::from_utf8_lossy(&prefix);
    let meta=META.get_or_init(||Regex::new(r#""type"\s*:\s*"session_meta"\s*,\s*"payload"\s*:\s*\{[^{}]*?"(?:session_id|id)"\s*:\s*"([^"]+)""#).unwrap());
    (&meta.captures(text.lines().next()?)?[1] == id).then(|| file.to_str().map(str::to_owned))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn repair_checks_session_identity_and_limits_cleanup_to_its_own_home() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        fs::write(home.join("AGENTS.md"), "global").unwrap();
        let record = json!({"env":{"CODEX_HOME":home,"CODEX_SQLITE_HOME":home,"OPENAI_BASE_URL":"","MODEL_PROVIDER":"","CODEX_CONFIG":""}});
        fs::write(
            home.join("config.toml"),
            "[model_providers.old]\nbase_url='https://old.example'",
        )
        .unwrap();
        let isolated = resume_record(&record, "old").await.unwrap().home.unwrap();
        let shared = isolated.temp.path();
        assert_eq!(
            fs::read_to_string(shared.join("AGENTS.md")).unwrap(),
            "global"
        );
        fs::write(shared.join("thread-writer-locks/test"), "lock").unwrap();
        assert!(home.join("thread-writer-locks/test").is_file());
        let db = Connection::open(home.join("state_5.sqlite")).unwrap();
        db.execute(
            "CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)",
            [],
        )
        .unwrap();
        let insert = |folder: &str, previous: &Path, valid: bool| {
            let id = Uuid::new_v4().to_string();
            let relative =
                Path::new(folder).join(format!("rollout-2026-12-23T12-01-02-{id}.jsonl"));
            let stable = home.join(&relative);
            fs::create_dir_all(stable.parent().unwrap()).unwrap();
            let meta = json!({"type":"session_meta","payload":{"id":if valid {&id}else{"other"}}});
            fs::write(&stable, meta.to_string()).unwrap();
            let old = previous.join(relative);
            db.execute(
                "INSERT INTO threads VALUES (?1,?2)",
                [id.as_str(), old.to_str().unwrap()],
            )
            .unwrap();
            (id, old, stable)
        };
        let path = |id: &str| {
            PathBuf::from(
                db.query_row("SELECT rollout_path FROM threads WHERE id=?1", [id], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap(),
            )
        };
        let previous = home.join("codexly-route-abc123");
        let (cold, _, stable) = insert("sessions/2026/12/23", &previous, true);
        let (other, unchanged, _) = insert("archived_sessions", &previous, true);
        let (child, temporary, archived) = insert("archived_sessions", isolated.temp.path(), true);
        let (wrong, invalid, _) = insert("archived_sessions", isolated.temp.path(), false);
        prepare(&record, &cold).await;
        assert_eq!(path(&cold), stable);
        assert_eq!(path(&child), temporary);
        isolated.finish().await;
        assert_eq!(path(&child), archived);
        assert_eq!(path(&other), unchanged);
        assert_eq!(path(&wrong), invalid);
        assert!(archived.is_file());
    }
}
