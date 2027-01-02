use codexly_daemon_client::{
    Bootstrap,
    local::{Client, Frame},
};
use hyper::Request;
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::{sleep, timeout},
};

const SERVER: &str = env!("CARGO_BIN_EXE_codexly-web-server");

fn desktop(root: &Path, idle_ms: u64) -> Client {
    Client::new(
        SERVER.into(),
        Bootstrap {
            application_directory: root.join("data"),
            legacy_directories: vec![],
            acp_host: root.join("unused"),
            acp_host_script: None,
            managed_path: None,
            migrate_instructions: false,
            idle_timeout_ms: Some(idle_ms),
        },
    )
}

async fn web(root: &Path, idle_ms: u64) -> (Child, String) {
    let mut gateway = Command::new(SERVER)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let config = json!({"applicationDirectory":root.join("data"), "acpHost":root.join("unused"),
        "standaloneCwd":root,"staticRoot":root.join("public"),"node":root.join("node"),
        "host":"127.0.0.1","port":0,"idleTimeoutMs":idle_ms,"access":{"pairingCode":"local-test"}});
    gateway
        .stdin
        .as_mut()
        .unwrap()
        .write_all(format!("{config}\n").as_bytes())
        .await
        .unwrap();
    let mut lines = BufReader::new(gateway.stdout.take().unwrap()).lines();
    let port = lines
        .next_line()
        .await
        .unwrap()
        .unwrap()
        .parse::<u16>()
        .unwrap();
    (gateway, format!("http://127.0.0.1:{port}/v1"))
}

#[tokio::test]
async fn web_and_desktop_reuse_the_first_owner_in_either_startup_order() {
    timeout(Duration::from_secs(30), async {
        for web_first in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let endpoint = root.join("data/.daemon-endpoint");
            let local = desktop(root, 15_000);
            let health = || local.request(Request::get("/v1/health").body(vec![]).unwrap());
            let (mut gateway, url, first) = if web_first {
                let (gateway, url) = web(root, 15_000).await;
                let first = std::fs::read(&endpoint).unwrap();
                assert_eq!(health().await.unwrap().status(), 200);
                (gateway, url, first)
            } else {
                assert_eq!(health().await.unwrap().status(), 200);
                let first = std::fs::read(&endpoint).unwrap();
                let (gateway, url) = web(root, 15_000).await;
                (gateway, url, first)
            };
            let http = reqwest::Client::builder().no_proxy().build().unwrap();
            assert_eq!(
                http.get(format!("{url}/health"))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            assert_eq!(std::fs::read(&endpoint).unwrap(), first);
            drop(http);
            gateway
                .stdin
                .take()
                .unwrap()
                .write_all(b"teardown\n")
                .await
                .unwrap();
            assert!(gateway.wait().await.unwrap().success());
            while endpoint.exists() {
                sleep(Duration::from_millis(20)).await;
            }
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn failed_desktop_authentication_does_not_replace_a_running_web_daemon() {
    timeout(Duration::from_secs(15), async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (mut gateway, url) = web(root, 30_000).await;
        let endpoint = root.join("data/.daemon-endpoint");
        // 模拟客户端读到另一组凭据。已登记的 Web 仍能使用原有连接。
        let mut changed = std::fs::read(&endpoint).unwrap();
        changed[16] ^= 1;
        std::fs::write(&endpoint, &changed).unwrap();
        let error = desktop(root, 300)
            .request(Request::get("/v1/health").body(vec![]).unwrap())
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(error.to_string().contains("凭据"));
        assert!(!error.to_string().contains("管理员"));
        assert_eq!(std::fs::read(&endpoint).unwrap(), changed);
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        assert_eq!(
            http.get(format!("{url}/health"))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        drop(http);
        gateway
            .stdin
            .take()
            .unwrap()
            .write_all(b"teardown\n")
            .await
            .unwrap();
        assert!(gateway.wait().await.unwrap().success());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn native_and_paired_web_share_writes_events_and_recover_after_idle() {
    timeout(Duration::from_secs(20), async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let local = desktop(root, 300);
        // 两个入口同时冷启动，Web 必须配对。桌面订阅不能把本机权限传给 TCP。
        let (events, (mut gateway, url)) =
            tokio::join!(local.subscribe("/v1/workbench/events"), web(root, 300));
        let mut events = events.unwrap();
        let frame = |f| match f {
            Frame::Text(text) => serde_json::from_str::<Value>(&text).unwrap(),
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(
            frame(events.receive().await.unwrap())["type"],
            "workbench.ready"
        );
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let task_url = format!("{url}/temporary/tasks");
        assert_eq!(http.get(&task_url).send().await.unwrap().status(), 401);
        let session = http
            .post(format!("{url}/access/pair"))
            .header("content-type", "application/json")
            .body(r#"{"code":"local-test"}"#)
            .send()
            .await
            .unwrap();
        let cookie = session.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        let private = http
            .get(format!("{url}/system/preferences"))
            .header("cookie", cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(private.status(), 404);
        let prepare = http
            .post(format!("{url}/system/prepare-update"))
            .header("cookie", cookie)
            .header("origin", url.trim_end_matches("/v1"))
            .send()
            .await
            .unwrap();
        assert_eq!(prepare.status(), 404);
        let prompt = r#"{"engine":"codex"}"#;
        let create = || {
            Request::post("/v1/temporary/tasks")
                .header("content-type", "application/json")
                .header("idempotency-key", "first")
                .body(prompt.as_bytes().to_vec())
                .unwrap()
        };
        let (native, public) = tokio::join!(
            local.request(create()),
            http.post(&task_url)
                .header("content-type", "application/json")
                .header("idempotency-key", "first")
                .header("origin", url.strip_suffix("/v1").unwrap())
                .header("cookie", cookie)
                .body(prompt)
                .send()
        );
        let native = native.unwrap();
        let public = public.unwrap();
        assert_eq!(native.status(), 201);
        assert_eq!(public.status(), 201);
        assert_eq!(public.bytes().await.unwrap(), *native.body());
        assert_eq!(
            frame(events.receive().await.unwrap())["type"],
            "catalog.changed"
        );
        drop(gateway.stdin.take());
        assert!(gateway.wait().await.unwrap().success());
        let endpoint = root.join("data/.daemon-endpoint");
        sleep(Duration::from_millis(500)).await;
        assert!(endpoint.exists());
        drop(events);
        while endpoint.exists() {
            sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(local.request(create()).await.unwrap().body(), native.body());
        while endpoint.exists() {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn prepare_update_waits_for_the_last_client_then_releases_the_installation() {
    let temp = tempfile::tempdir().unwrap();
    let local = desktop(temp.path(), 15_000);
    let mut other = local.subscribe("/v1/workbench/events").await.unwrap();
    assert!(matches!(other.receive().await.unwrap(), Frame::Text(_)));
    let endpoint = temp.path().join("data/.daemon-endpoint");
    let owner = std::fs::read(&endpoint).unwrap();
    let prepare = || {
        Request::post("/v1/system/prepare-update")
            .body(vec![])
            .unwrap()
    };
    assert_eq!(local.request(prepare()).await.unwrap().status(), 200);
    sleep(Duration::from_millis(150)).await;
    assert_eq!(std::fs::read(&endpoint).unwrap(), owner);

    // 模拟安装确认之后、最后一个订阅断开之前又提交了任务。后台必须复查实际工作。
    let store =
        codexly_service::local_catalog::LocalCatalog::at(&temp.path().join("data")).unwrap();
    store.call("task.put", json!({"id":"task","provider":"codex","projectId":null,"title":"",
        "cwd":temp.path(),"sessionId":null,"updatedAt":1,"pinned":false,"archived":false,"status":"active"}))
        .await.unwrap();
    drop(other);
    sleep(Duration::from_millis(250)).await;
    store
        .call("task.patch", json!({"id":"task","status":"idle"}))
        .await
        .unwrap();
    assert_eq!(std::fs::read(&endpoint).unwrap(), owner);
    assert_eq!(local.request(prepare()).await.unwrap().status(), 200);
    timeout(Duration::from_secs(5), async {
        while endpoint.exists() {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn only_native_channels_can_migrate_os_preferences_and_subscribe_to_tray() {
    let temp = tempfile::tempdir().unwrap();
    let local = desktop(temp.path(), 300);
    let read = || Request::get("/v1/system/preferences").body(vec![]).unwrap();
    let response = local.request(read()).await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.body().as_ref(), b"null");
    let write = |method: &str, path: &str, data: Value| {
        Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&data).unwrap())
            .unwrap()
    };
    let upload = |path: &str, name: &str, value: &str, bytes: &[u8]| {
        let mut message =
            format!("--test\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
                .into_bytes();
        message.extend_from_slice(b"--test\r\nContent-Disposition: form-data; name=\"metadata\"\r\n\r\n{\"id\":\"img\",\"name\":\"test.png\",\"mediaType\":\"image/png\",\"createdAt\":42}\r\n");
        message.extend_from_slice(b"--test\r\nContent-Disposition: form-data; name=\"image\"; filename=\"img\"\r\nContent-Type: image/png\r\n\r\n");
        message.extend_from_slice(bytes);
        message.extend_from_slice(b"\r\n--test--\r\n");
        Request::post(path)
            .header("content-type", "multipart/form-data; boundary=test")
            .body(message)
            .unwrap()
    };
    let png = b"\x89PNG\r\n\x1a\n\x80";
    let legacy = |data: &[u8]| {
        upload(
            "/v1/system/preferences",
            "preferences",
            r#"{"codeagent.theme-preference":"dark"}"#,
            data,
        )
    };
    assert!(
        local
            .request(legacy(b"invalid"))
            .await
            .unwrap()
            .status()
            .is_client_error()
    );
    assert_eq!(
        local.request(read()).await.unwrap().body().as_ref(),
        b"null"
    );
    assert_eq!(
        local.request(legacy(png)).await.unwrap().body().as_ref(),
        b"true"
    );
    let image = || {
        Request::get("/v1/system/backgrounds/img")
            .body(vec![])
            .unwrap()
    };
    assert_eq!(local.request(image()).await.unwrap().body().as_ref(), png);
    let updated = b"\x89PNG\r\n\x1a\n\xff";
    let replace = upload(
        "/v1/system/backgrounds",
        "deletedIds",
        r#"["img"]"#,
        updated,
    );
    assert_eq!(local.request(replace).await.unwrap().status(), 200);
    assert_eq!(
        local.request(image()).await.unwrap().body().as_ref(),
        updated
    );
    let update = write(
        "PUT",
        "/v1/system/preferences",
        json!({"codeagent.theme-preference":"light"}),
    );
    assert_eq!(local.request(update).await.unwrap().status(), 200);
    assert_eq!(
        local.request(legacy(png)).await.unwrap().body().as_ref(),
        b"false"
    );
    assert_eq!(
        local.request(image()).await.unwrap().body().as_ref(),
        updated
    );
    let prefs = local.request(read()).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(prefs.body()).unwrap()["codeagent.theme-preference"],
        "light"
    );
    let unowned = write(
        "POST",
        "/v1/system/terminal-root",
        json!({"projectId":"missing","rootId":"root","rootPath":temp.path()}),
    );
    assert!(
        local
            .request(unowned)
            .await
            .unwrap()
            .status()
            .is_client_error()
    );
    let mut socket = local.subscribe("/v1/system/events").await.unwrap();
    let Frame::Text(initial) = socket.receive().await.unwrap() else {
        panic!("tray snapshot missing")
    };
    assert_eq!(
        serde_json::from_str::<Value>(&initial).unwrap(),
        json!({"data":[]})
    );
}

#[tokio::test]
async fn idle_wake_preserves_only_the_current_gateways_live_lan_sessions() {
    timeout(Duration::from_secs(20), async {
        let temp = tempfile::tempdir().unwrap();
        let endpoint = temp.path().join("data/.daemon-endpoint");
        let (mut gateway, url) = web(temp.path(), 300).await;
        let http = reqwest::Client::builder()
            .no_proxy()
            .pool_max_idle_per_host(0)
            .build()
            .unwrap();
        let pair = |code: &str| {
            http.post(format!("{url}/access/pair"))
                .header("content-type", "application/json")
                .body(json!({"code":code}).to_string())
                .send()
        };
        let login = || async {
            let response = pair("local-test").await.unwrap();
            response.headers()["set-cookie"]
                .to_str()
                .unwrap()
                .split(';')
                .next()
                .unwrap()
                .to_owned()
        };
        let live = login().await;
        let revoked = login().await;
        assert!(
            http.post(format!("{url}/access/logout"))
                .header("origin", url.strip_suffix("/v1").unwrap())
                .header("cookie", &revoked)
                .send()
                .await
                .unwrap()
                .status()
                .is_success()
        );
        for _ in 0..5 {
            assert_eq!(pair("wrong").await.unwrap().status(), 403);
        }
        while endpoint.exists() {
            sleep(Duration::from_millis(20)).await;
        }
        let projects = |url: &str, cookie: &str| {
            http.get(format!("{url}/projects"))
                .header("cookie", cookie)
                .send()
        };
        assert_eq!(projects(&url, &live).await.unwrap().status(), 200);
        assert_eq!(projects(&url, &revoked).await.unwrap().status(), 401);
        assert_eq!(pair("local-test").await.unwrap().status(), 429);
        let (mut other, second) = web(temp.path(), 300).await;
        assert_eq!(projects(&second, &live).await.unwrap().status(), 401);
        for child in [&mut gateway, &mut other] {
            drop(child.stdin.take());
            assert!(child.wait().await.unwrap().success());
        }
        while endpoint.exists() {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn desktop_gateway_shares_settings_without_exposing_its_private_control() {
    use codexly_daemon_client as ipc;
    async fn exchange(child: &mut Child, input: Value) -> Value {
        ipc::write(child.stdin.as_mut().unwrap(), &input)
            .await
            .unwrap();
        ipc::read(child.stdout.as_mut().unwrap()).await.unwrap()
    }
    let check = async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let web_root = root.join("web");
        std::fs::create_dir(&web_root).unwrap();
        std::fs::create_dir(root.join("data")).unwrap();
        std::fs::write(web_root.join("index.html"), "standalone browser").unwrap();
        let mut child = Command::new(SERVER)
            .arg("--desktop-web")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let config = json!({"runtime":{"applicationDirectory":root.join("data"),
            "legacyDirectories":[], "acpHost":root.join("unused"), "migrateInstructions":false, "idleTimeoutMs":300},
            "staticRoot":web_root});
        ipc::write(child.stdin.as_mut().unwrap(), &config)
            .await
            .unwrap();
        let first = exchange(&mut child, Value::Null).await;
        assert_eq!(first["status"], 200);
        let status = &first["body"];
        assert_eq!(status["persistent"], true);
        assert_eq!(status["enabled"], true);
        assert!(status["lanPort"].is_null());
        let url = status["localUrl"].as_str().unwrap();
        let http = reqwest::Client::builder()
            .no_proxy()
            .pool_max_idle_per_host(0)
            .build()
            .unwrap();
        let get = |path: &str| http.get(format!("{url}{path}")).send();
        assert_eq!(
            get("/").await.unwrap().text().await.unwrap(),
            "standalone browser"
        );
        assert_eq!(get("/v1/system/preferences").await.unwrap().status(), 404);
        let update = http
            .post(format!("{url}/v1/app-update"))
            .header("content-type", "application/json")
            .body(r#"{"version":"1.0.0"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(update.status(), 403);
        let current = exchange(
            &mut child,
            json!({"revision":status["revision"],"allowExternalFiles":true}),
        )
        .await;
        assert_eq!(current["body"]["allowExternalFiles"], true);
        let endpoint = root.join("data/.daemon-endpoint");
        while endpoint.exists() {
            sleep(Duration::from_millis(20)).await;
        }
        let visible: Value =
            serde_json::from_str(&get("/v1/web-access").await.unwrap().text().await.unwrap())
                .unwrap();
        assert_eq!(visible, current["body"]);
        let changes = json!({"revision":visible["revision"],"allowExternalFiles":false});
        let updated = http
            .patch(format!("{url}/v1/web-access"))
            .header("content-type", "application/json")
            .header("origin", url)
            .body(changes.to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(updated.status(), 200);
        let saved = exchange(&mut child, Value::Null).await;
        assert_eq!(saved["body"]["allowExternalFiles"], false);

        // 桌面通过私有管道开启 LAN，代理域名只能用于需要配对的端口。
        let password = format!("Aa9{}", uuid::Uuid::new_v4());
        let active = exchange(
            &mut child,
            json!({"revision":saved["body"]["revision"],"lanEnabled":true,"password":password}),
        )
        .await;
        assert_eq!(active["status"], 200);
        let lan = format!("http://127.0.0.1:{}", active["body"]["lanPort"]);
        let host = "workbench.example:443";
        let projects = |base: &str| http.get(format!("{base}/v1/projects")).header("host", host);
        assert_eq!(projects(url).send().await.unwrap().status(), 403);
        assert_eq!(projects(&lan).send().await.unwrap().status(), 401);
        let pair = |origin: &str| {
            http.post(format!("{lan}/v1/access/pair"))
                .header("host", host)
                .header("origin", origin)
                .header("content-type", "application/json")
                .body(json!({"code":password}).to_string())
                .send()
        };
        for origin in ["https://other.example", "https://workbench.example:8443"] {
            assert_eq!(pair(origin).await.unwrap().status(), 403, "{origin}");
        }
        let paired = pair("https://workbench.example").await.unwrap();
        assert_eq!(paired.status(), 200);
        let cookie = paired.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        let session = projects(&lan)
            .header("cookie", cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(session.status(), 200);
        drop(child.stdin.take());
        assert!(child.wait().await.unwrap().success());
        assert!(get("/v1/health").await.is_err());
        while endpoint.exists() {
            sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(Duration::from_secs(30), check).await.unwrap();
}
