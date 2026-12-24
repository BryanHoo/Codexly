use std::{process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};

/// 仅供调用方已验证的 HTTP(S) 地址使用，直接传参避免经过 shell。
pub async fn open_browser(url: &str) -> bool {
    #[cfg(target_os = "macos")]
    let commands: &[&[&str]] = &[&["open"]];
    #[cfg(windows)]
    let commands: &[&[&str]] = &[&["rundll32.exe", "url.dll,FileProtocolHandler"]];
    #[cfg(not(any(windows, target_os = "macos")))]
    let commands: &[&[&str]] = &[&["xdg-open"], &["gio", "open"], &["sensible-browser"]];
    for args in commands {
        let Ok(mut child) = Command::new(args[0])
            .args(&args[1..])
            .arg(url)
            .env_remove("CODEXLY_LAN_PASSWORD")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            continue;
        };
        match timeout(Duration::from_millis(500), child.wait()).await {
            Ok(Ok(status)) if status.success() => return true,
            Err(_) => {
                let _ = child.wait().await;
                return true;
            }
            _ => {}
        }
    }
    false
}
