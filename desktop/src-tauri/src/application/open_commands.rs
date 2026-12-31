fn external_url(input: &str) -> Option<tauri::Url> {
    // 窗口权限只决定谁能调用。原生边界仍须限制协议，禁止把文件路径或自定义协议交给系统。
    let url = tauri::Url::parse(input).ok()?;
    matches!(url.scheme(), "http" | "https").then_some(url)
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), &'static str> {
    let url = external_url(&url).ok_or("Invalid external URL")?;
    // 沿用原插件的系统默认浏览器调用，不允许前端指定程序或额外参数。
    tauri::async_runtime::spawn_blocking(move || open::that_detached(url.as_str()))
        .await
        .map_err(|_| "Failed to start URL opener")?
        .map_err(|_| "Failed to open external URL")
}

#[cfg(test)]
mod tests {
    use super::external_url;

    #[test]
    fn external_links_only_accept_web_urls() {
        for url in [
            "https://example.org/login?code=a%2Bb#next",
            "http://localhost:3000/",
        ] {
            assert_eq!(external_url(url).unwrap().as_str(), url);
        }
        for input in [
            "file:///etc/hosts",
            "javascript:alert(1)",
            "mailto:a@b",
            "tauri://localhost",
            "https://",
            "/tmp/file",
            "--help",
        ] {
            assert!(external_url(input).is_none(), "{input}");
        }
    }
}
