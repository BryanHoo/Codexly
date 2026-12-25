use codexly_service::{app_data_migration::prepare, local_catalog::LocalCatalog};
use serde_json::{Value, json};
use std::{path::Path, process::Command};

fn web(root: &Path) {
    let result = Command::new(env!("CARGO_BIN_EXE_codexly-web-server"))
        .arg("--doctor-storage")
        .arg(root)
        .env("CODEX_SQLITE_HOME", root)
        .env("OPENCODE_TEST_HOME", root)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let diagnostics: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(diagnostics["migrationVersion"], 35);
    assert_eq!(diagnostics["integrityCheck"], "ok");
}

#[tokio::test]
async fn web_process_and_desktop_storage_share_first_launch_and_restarts() {
    for order in ["desktop", "web", "concurrent"] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // 对应桌面 setup 的迁移和游标读取，Web 另起真实进程以覆盖文件锁。
        let desktop = || prepare(root, &[]).unwrap();
        let _owner = match order {
            "desktop" => desktop(),
            "web" => {
                web(root);
                desktop()
            }
            _ => std::thread::scope(|scope| {
                scope.spawn(|| web(root));
                desktop()
            }),
        };
        let catalog = LocalCatalog::at(root).unwrap();
        let before = catalog.change_cursor().await.unwrap();
        catalog
            .call(
                "project.put",
                json!({
                    "id":"p","name":"项目","path":root,"createdAt":"2026-01-01T00:00:00Z"
                }),
            )
            .await
            .unwrap();
        web(root);
        assert!(catalog.change_cursor().await.unwrap() > before);
        drop(catalog);
        desktop();
        let projects = LocalCatalog::at(root)
            .unwrap()
            .call("project.list", json!({}))
            .await
            .unwrap();
        assert_eq!(projects.as_array().unwrap().len(), 1);
        assert_eq!(projects[0]["id"], "p");
        assert!(!root.join("state.sqlite3").exists());
    }
}
