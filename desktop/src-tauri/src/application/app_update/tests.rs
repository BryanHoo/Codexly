use super::*;
use serde_json::json;
use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn test_app() -> tauri::App<MockRuntime> {
    let mut context = mock_context(noop_assets());
    context.config_mut().plugins.0.insert(
        "updater".into(),
        json!({
            "endpoints": ["http://127.0.0.1:0/latest.json"],
            "dangerousInsecureTransportProtocol": true,
            "pubkey": "invalid"
        }),
    );
    mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap()
}

#[tokio::test]
async fn manifest_without_notes_uses_environment_proxy_and_rejects_unsigned_download() {
    // 只修改子进程的代理环境。目标端口不可直连，代理只响应清单和安装包两次请求。
    if std::env::var_os("CODEXLY_TEST_RELEASE_CLIENT").is_some() {
        let app = test_app();
        let result = check_for_update(app.handle()).await;
        let info = update_info("0.1.0", &result);
        assert_eq!(info.status, "available");
        assert!(info.update_available);
        assert_eq!(info.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(info.release_notes_version, "0.2.0");
        assert!(info.release_notes.contains("/blob/v0.2.0/CHANGELOG.md"));
        assert!(matches!(
            download_update(result.unwrap().unwrap(), None).await,
            Err(AppError::AppUpdateInstallFailed)
        ));
        return;
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let manifest =
            r#"{"version":"0.2.0","url":"http://127.0.0.1:0/package","signature":"invalid"}"#;
        for (path, body) in [("latest.json", manifest), ("package", "unsigned")] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            while !bytes.ends_with(b"\r\n\r\n") {
                bytes.push(socket.read_u8().await.unwrap());
            }
            let request = String::from_utf8(bytes).unwrap();
            assert!(
                request.starts_with(&format!("GET http://127.0.0.1:0/{path} ")),
                "{request}"
            );
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let status = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", std::thread::current().name().unwrap()])
        .env("CODEXLY_TEST_RELEASE_CLIENT", "1")
        .env("HTTP_PROXY", format!("http://{address}"))
        .env_remove("REQUEST_METHOD")
        .env("NO_PROXY", "example.invalid")
        .env_remove("no_proxy")
        .status()
        .await
        .unwrap();
    assert!(status.success());
    server.await.unwrap();
}

#[test]
fn manifest_notes_follow_the_available_version_and_respect_utf8_limit() {
    let app = test_app();
    let manifest = json!({
        "version": "0.2.0",
        "notes": format!("  新增功能{}", "测".repeat(MAX_RELEASE_NOTES_BYTES / 3)),
        "url": "https://example.invalid/package",
        "signature": "test"
    });
    let result = app.updater().unwrap().restore_update(manifest);
    let info = update_info("0.1.0", &result);
    assert_eq!(info.status, "available");
    assert_eq!(info.release_notes_version, "0.2.0");
    assert!(info.release_notes.starts_with("新增功能"));
    assert!(info.release_notes.len() <= MAX_RELEASE_NOTES_BYTES);
}

#[test]
fn current_and_invalid_manifests_never_offer_installation() {
    let app = test_app();
    let updater = app.updater().unwrap();
    for (version, status) in [
        ("0.1.0", "current"),
        ("0.0.9", "current"),
        ("bad", "check-failed"),
        ("0.2.0", "check-failed"),
    ] {
        // 新版本缺少当前平台产物时不能提供安装入口。
        let result = updater.restore_update(json!({"version": version, "platforms": {}}));
        let info = update_info("0.1.0", &result);
        assert_eq!(info.status, status);
        assert!(!info.update_available);
        assert_eq!(info.release_notes, local_release_notes("0.1.0"));
    }
}

#[tokio::test]
async fn stalled_response_body_should_report_connection_failure() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        socket.read_u8().await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{")
            .await
            .unwrap();
        std::future::pending::<()>().await;
    });
    let app = test_app();
    let result = app
        .updater_builder()
        .endpoints(vec![
            format!("http://{address}/latest.json").parse().unwrap(),
        ])
        .unwrap()
        .no_proxy()
        .timeout(Duration::from_secs(1))
        .build()
        .unwrap()
        .check()
        .await;
    server.abort();
    assert_eq!(update_info("0.1.0", &result).status, "connection-failed");
}
