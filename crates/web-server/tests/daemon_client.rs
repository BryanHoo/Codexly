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

fn desktop(root: &Path) -> Client {
    Client::new(
        SERVER.into(),
        Bootstrap {
            application_directory: root.join("data"),
            legacy_directories: vec![],
            acp_host: root.join("unused"),
            acp_host_script: None,
            managed_path: None,
            standalone_cwd: root.to_owned(),
            workspace_roots: vec![],
            migrate_instructions: false,
            idle_timeout_ms: Some(300),
        },
    )
}

async fn web(root: &Path) -> (Child, String) {
    let mut gateway = Command::new(SERVER)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let config = json!({"applicationDirectory":root.join("data"), "acpHost":root.join("unused"),
        "standaloneCwd":root,"staticRoot":root.join("public"),"node":root.join("node"),
        "host":"127.0.0.1","port":0,"idleTimeoutMs":300,"access":{"pairingCode":"local-test"}});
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
async fn native_and_paired_web_share_writes_events_and_recover_after_idle() {
    timeout(Duration::from_secs(20), async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let local = desktop(root);
        // 两个入口同时冷启动，Web 必须配对。桌面订阅不能把本机权限传给 TCP。
        let (events, (mut gateway, url)) =
            tokio::join!(local.subscribe("/v1/workbench/events"), web(root));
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
