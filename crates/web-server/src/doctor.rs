use codexly_service::{
    acp_process::ProcessGuard, acp_transport, app_data_migration, local_catalog::LocalCatalog,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::BufReader, process::Command, time::timeout};

type Error = Box<dyn std::error::Error>;

#[derive(Deserialize)]
struct Agent {
    engine: String,
    name: String,
    #[serde(rename = "protocolVersion")]
    version: Option<u32>,
    #[serde(rename = "appServerVersion")]
    app_server_version: Option<String>,
}

// 只接受宿主的一次性诊断帧，不能用安装进度推断实际握手成功。
async fn inspect(host: &Path) -> Result<Vec<Agent>, Error> {
    let mut command = Command::new(host);
    command
        .arg("--doctor")
        .env_remove("CODEXLY_LAN_PASSWORD")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true);
    let guard = ProcessGuard::configure(&mut command, |_, _| {})?;
    let mut child = command.spawn()?;
    let _guard = guard.attach(&child)?;
    let mut stdout = BufReader::new(child.stdout.take().ok_or("ACP host stdout unavailable")?);
    let mut report = acp_transport::read_frame(&mut stdout, &mut Vec::new(), 65536).await?;
    if !child.wait().await?.success() || report["protocol"] != "codexly-acp-host/1" {
        return Err("ACP 宿主探测失败或协议不匹配".into());
    }
    let agents: Vec<Agent> = serde_json::from_value(report["agents"].take())?;
    if agents.iter().any(|a| {
        let valid = match (a.engine.as_str(), a.version, &a.app_server_version) {
            ("codex", None, Some(version)) => {
                !version.is_empty()
                    && version.len() <= 64
                    && version
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
            }
            (engine, Some(1), None) => engine != "codex",
            _ => false,
        };
        !valid
            || [&a.engine, &a.name]
                .iter()
                .any(|s| s.is_empty() || s.chars().any(char::is_control))
    }) {
        return Err("ACP Agent 握手结果无效".into());
    }
    Ok(agents)
}

fn validate(db: &Value) -> Result<(), Error> {
    if db["writable"] != true {
        return Err("SQLite database is not writable".into());
    }
    if db["migrationVersion"] != 35 {
        return Err("SQLite migrations are not applied".into());
    }
    if db["integrityCheck"] != "ok" {
        return Err(format!("SQLite integrity_check failed: {}", db["integrityCheck"]).into());
    }
    if !db["journalMode"]
        .as_str()
        .is_some_and(|m| m.eq_ignore_ascii_case("wal"))
    {
        return Err(format!(
            "SQLite journal_mode must be WAL; found {}",
            db["journalMode"]
        )
        .into());
    }
    if db["foreignKeys"] != true || db["synchronous"] != "full" || db["busyTimeout"] != 5000 {
        return Err("SQLite PRAGMA configuration is invalid".into());
    }
    Ok(())
}

pub async fn run(mut args: impl Iterator<Item = std::ffi::OsString>) -> Result<(), Error> {
    let node = args.next().ok_or("Missing Node version")?;
    let node = node.to_str().ok_or("Invalid Node version")?;
    if !node
        .split('.')
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .is_some_and(|major| major >= 24)
    {
        return Err(format!("需要 Node.js 24.0.0 或更高版本，当前版本为 {node}").into());
    }
    println!("Node.js {node}");
    let host = PathBuf::from(args.next().ok_or("Missing ACP host")?);
    let root = PathBuf::from(args.next().ok_or("Missing application directory")?);
    // 整体限时也覆盖宿主退出。超时会释放进程守卫，回收探测启动的子进程。
    for agent in timeout(Duration::from_secs(45), inspect(&host))
        .await
        .map_err(|_| "ACP 握手超时")??
    {
        if let Some(version) = agent.app_server_version {
            println!("Codex App Server {version} (stdio)");
        } else {
            println!("ACP {} 协议 v1 ({})", agent.engine, agent.name);
        }
    }
    let sources: Vec<PathBuf> = args.map(PathBuf::from).collect();
    let _owner = app_data_migration::prepare(&root, &sources)?;
    let db = LocalCatalog::at(&root)?.diagnose()?;
    validate(&db)?;
    println!(
        "SQLite 可写 ({})",
        root.join(app_data_migration::DATABASE).display()
    );
    println!("SQLite migration {}", db["migrationVersion"]);
    println!("SQLite integrity_check ok");
    println!("SQLite journal_mode wal");
    println!(
        "SQLite PRAGMA foreign_keys=ON synchronous=FULL busy_timeout={}",
        db["busyTimeout"]
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_reduced_durability() {
        let mut db = serde_json::json!({"writable":true,"migrationVersion":35,"integrityCheck":"ok","journalMode":"wal","foreignKeys":true,"synchronous":"full","busyTimeout":5000});
        validate(&db).unwrap();
        db["synchronous"] = "normal".into();
        assert!(validate(&db).unwrap_err().to_string().contains("PRAGMA"));
    }
}
