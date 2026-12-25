use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
    time::{Duration, Instant},
};

use tokio::{process::Command, sync::Mutex, time::timeout};

type Icons = HashMap<String, String>;
type AppPaths = BTreeMap<&'static str, String>;

struct CachedIcons {
    paths: AppPaths,
    expires: Instant,
    icons: Arc<Icons>,
}

static CACHE: Mutex<Option<CachedIcons>> = Mutex::const_new(None);
const SCRIPTS: &str =
    include_str!("../../../../../packages/protocol/src/project-open-icon-scripts.json");

pub(super) async fn load(platform: &str, paths: AppPaths) -> Arc<Icons> {
    // 相同宿主的并发能力查询复用一次批量读取，应用安装路径改变时立即刷新。
    let mut cache = CACHE.lock().await;
    if let Some(entry) = cache.as_ref()
        && entry.paths == paths
        && entry.expires > Instant::now()
    {
        return Arc::clone(&entry.icons);
    }
    let icons = Arc::new(read_icons(platform, &paths).await.unwrap_or_default());
    *cache = Some(CachedIcons {
        paths,
        expires: Instant::now() + Duration::from_secs(60),
        icons: Arc::clone(&icons),
    });
    icons
}

async fn read_icons(platform: &str, paths: &AppPaths) -> Option<Icons> {
    if paths.is_empty() {
        return None;
    }
    let scripts: HashMap<&str, Vec<String>> = serde_json::from_str(SCRIPTS).ok()?;
    let script = scripts.get(platform)?.join("\n");
    let input = serde_json::to_string(paths).ok()?;
    let mut command = platform_command(&script, &input);
    command.env_remove("CODEXLY_LAN_PASSWORD");
    // 读取超时或取消时回收子进程，菜单仍可使用已有应用条目。
    let output = timeout(Duration::from_secs(2), command.kill_on_drop(true).output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() || output.stdout.len() > 512 * 1024 {
        return None;
    }
    let mut icons: Icons = serde_json::from_slice(&output.stdout).ok()?;
    icons.retain(|id, icon| {
        paths.contains_key(id.as_str())
            && icon.len() <= 32_768
            && (icon.starts_with("data:image/png;base64,")
                || icon.starts_with("data:image/svg+xml;base64,"))
    });
    Some(icons)
}

#[cfg(target_os = "macos")]
fn platform_command(script: &str, input: &str) -> Command {
    let mut command = Command::new("/usr/bin/osascript");
    command.args(["-l", "JavaScript", "-e", script, input]);
    command
}

#[cfg(target_os = "linux")]
fn platform_command(script: &str, input: &str) -> Command {
    let mut command = Command::new("/usr/bin/python3");
    command.args(["-I", "-c", script, input]);
    command
}

#[cfg(target_os = "windows")]
fn platform_command(script: &str, input: &str) -> Command {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::path::PathBuf;

    let root =
        std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    let mut command = Command::new(root.join("System32/WindowsPowerShell/v1.0/powershell.exe"));
    let encoded = STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    command
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .env("CODEXLY_PROJECT_OPEN_ICON_PATHS", input)
        .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
}
