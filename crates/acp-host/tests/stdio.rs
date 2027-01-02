#[path = "stdio/codex.rs"]
mod codex;
use codexly_service::local_catalog::LocalCatalog;
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

const HOST: &str = env!("CARGO_BIN_EXE_acp-host");

struct Peer {
    child: Child,
    output: BufReader<ChildStdout>,
    foreground: Vec<Value>,
}

impl Peer {
    fn new(path: &Path) -> Self {
        Self::started(path, "")
    }
    fn started(path: &Path, start: &str) -> Self {
        Self::in_directory(path, start, &path.join("宿主 data"))
    }
    fn in_directory(path: &Path, start: &str, data: &Path) -> Self {
        let mut command = Command::new(HOST);
        if path.join("bin space/npm").exists() {
            // 模拟离线安装，禁止测试宿主访问真实 npm 源。
            command
                .env("HTTPS_PROXY", "http://127.0.0.1:0")
                .env("https_proxy", "http://127.0.0.1:0")
                .env("NO_PROXY", "")
                .env("no_proxy", "");
        }
        Self::spawn(command, path, start, data)
    }

    fn spawn(command: Command, path: &Path, start: &str, data: &Path) -> Self {
        Self::with_path(command, path, start, data, &path.join("bin space"))
    }
    fn with_path(
        mut command: Command,
        path: &Path,
        start: &str,
        data: &Path,
        search: &Path,
    ) -> Self {
        let mut child = command
            .env_remove("CODEXLY_GLOBAL_INSTRUCTIONS_FILE")
            .env_remove("CODEX_PATH")
            .env_remove("CODEX_CONFIG")
            .env_remove("CODEX_SQLITE_HOME")
            .env_remove("MODEL_PROVIDER")
            .env_remove("OPENAI_BASE_URL")
            .env_remove("AWS_BEARER_TOKEN_BEDROCK")
            .env("CODEXLY_APP_STARTED_AT_MS", start)
            .env("PATH", search)
            .env("SHELL", path.join("test-shell"))
            .env("CODEX_HOME", path.join(".codex"))
            .env_remove("OPENCODE_CONFIG")
            .env_remove("OPENCODE_CONFIG_CONTENT")
            .env_remove("OPENCODE_CONFIG_DIR")
            .env_remove("CODEFREE_O_PATH")
            .env("OPENCODE_TEST_HOME", path)
            .env("HOME", path)
            .env("USERPROFILE", path)
            .arg(data)
            .arg(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            output,
            foreground: Vec::new(),
        }
    }

    async fn send(&mut self, frame: Value) {
        let bytes = format!("{frame}\n");
        self.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(bytes.as_bytes())
            .await
            .unwrap();
    }

    async fn read(&mut self) -> Value {
        self.read_with_timeout(5).await
    }

    async fn read_with_timeout(&mut self, seconds: u64) -> Value {
        timeout(Duration::from_secs(seconds), async {
            loop {
                let mut line = String::new();
                self.output.read_line(&mut line).await.unwrap();
                let frame: Value = serde_json::from_str(&line).unwrap();
                // 前台状态与命令回执分开收集，避免异步广播占用下一个请求的回执。
                let event = &frame["event"];
                if event["type"] == "acp.session.updated"
                    && event["payload"]["state"]["foreground"].is_string()
                {
                    self.foreground.push(frame);
                } else {
                    return frame;
                }
            }
        })
        .await
        .unwrap()
    }

    async fn finish(&mut self, success: bool) {
        self.child.stdin.take();
        assert_eq!(
            timeout(Duration::from_secs(5), self.child.wait())
                .await
                .unwrap()
                .unwrap()
                .success(),
            success
        );
    }
}

#[tokio::test]
#[ignore = "发布作业安装真实 CodeFree O 包，需要 npm 和网络"]
async fn compiled_codefree_registry_install_and_handshake() {
    // 防止开发构建内嵌的本地包冒充 Registry 实装，或发布前误测已上线版本。
    assert_eq!(
        cfg!(local_codefree),
        std::env::var_os("CODEXLY_CODEFREE_ARCHIVE").is_some()
    );
    registry_handshake("acp-codefree-o").await;
}

#[tokio::test]
#[ignore = "发布作业安装固定版本的 npm 包和平台归档，需要网络"]
async fn compiled_curated_registry_install_and_handshake() {
    registry_handshake("acp-antigravity-acp").await;
}

#[tokio::test]
#[ignore = "安装固定版本的官方 CLI 并启动 App Server，需要网络"]
async fn compiled_codex_registry_install_and_handshake() {
    registry_handshake("codex").await;
}

async fn registry_handshake(engine: &str) {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("宿主 data");
    std::fs::create_dir(&home).unwrap();
    let path = home.as_path();
    std::fs::create_dir(path.join(".codex")).unwrap();
    let db = LocalCatalog::at(path).unwrap();
    let host = || {
        let mut command = Command::new(HOST);
        command
            .env("HOME", path)
            .env("USERPROFILE", path)
            .env("CODEXLY_HOME", path)
            .env("CODEX_HOME", path.join(".codex"))
            .env_remove("CODEX_PATH")
            .env_remove("OPENAI_API_KEY")
            .env("OPENCODE_TEST_HOME", path)
            .env_remove("CODEFREE_O_PATH")
            .env("XDG_CONFIG_HOME", path)
            .env("XDG_DATA_HOME", path)
            .env("XDG_CACHE_HOME", path);
        command
    };
    let search = std::env::var_os("PATH").unwrap();
    let data = path.join("engines/acp");
    let mut peer = Peer::with_path(host(), path, "", &data, Path::new(&search));
    peer.send(json!({"id":7,"method":"agents.install","params":{"engine":engine}}))
        .await;
    // 大型平台归档可能下载数十分钟。宿主按需提供进度，只有实际收到新字节才续期。
    let mut received = 0;
    let mut last_progress = tokio::time::Instant::now();
    loop {
        // 只等待缓冲区可读，避免取消 read_line 时丢弃半条协议帧。
        if timeout(Duration::from_secs(30), peer.output.fill_buf())
            .await
            .is_err()
        {
            peer.send(json!({"id":8,"method":"agents.progress"})).await;
        }
        let frame = peer.read_with_timeout(30).await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["id"] == 8 {
            let progress = &frame["result"]["operations"][0]["progress"];
            eprintln!("{engine} {progress}");
            if let Some(bytes) = progress["received"].as_u64().filter(|n| *n > received) {
                received = bytes;
                last_progress = tokio::time::Instant::now();
            }
            assert!(
                last_progress.elapsed() < Duration::from_secs(330),
                "{engine} installation stalled at {progress}"
            );
        } else if frame["id"] == 7 {
            assert!(frame.get("error").is_none(), "{engine}: {}", frame["error"]);
            let row = frame["result"]["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["engine"] == engine)
                .unwrap();
            assert_eq!(row["installed"], true);
            assert_eq!(row["installedVersion"], row["version"]);
            break;
        }
    }
    let file = data.join(format!("agents/{engine}.json"));
    let record: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    if engine == "codex" {
        assert_eq!(record["args"], json!(["app-server"]));
        assert_eq!(
            Path::new(record["command"].as_str().unwrap())
                .file_stem()
                .unwrap(),
            "codex"
        );
        let runtime = data
            .join("agents/runtimes/codex")
            .join(record["managed"]["revision"].as_str().unwrap());
        assert!(
            !runtime
                .join("node_modules/@agentclientprotocol/codex-acp")
                .exists()
        );
    }
    assert_eq!(record["setupPending"], true);
    if engine == "acp-codefree-o" {
        let page = peer
            .agents(&db, "agent.inspect", json!({"engine":engine}))
            .await;
        assert_eq!(page["result"]["authStatus"]["kind"], "none", "{page}");
        assert_eq!(page["result"]["protocolVersion"], 1);
    }
    peer.finish(true).await;

    // 发布冒烟测试没有真实凭据。只在隔离目录中模拟完成配置，用 doctor 真正启动归档中的适配器。
    let mut configured = record.clone();
    configured
        .as_object_mut()
        .unwrap()
        .shift_remove("setupPending");
    configured["enabled"] = json!(true);
    std::fs::write(&file, configured.to_string()).unwrap();
    let output = timeout(
        Duration::from_secs(60),
        host().arg("--doctor").kill_on_drop(true).output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{engine}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    let agents = report["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["engine"], engine);
    if engine == "codex" {
        assert_eq!(agents[0]["appServerVersion"], record["managed"]["version"]);
    } else {
        assert_eq!(agents[0]["protocolVersion"], 1);
    }
    assert!(agents[0]["name"].as_str().is_some_and(|s| !s.is_empty()));
    if engine == "acp-codefree-o" {
        assert_eq!(agents[0]["name"], "CodeFree O");
    }
}

fn start(path: &Path, id: i64, project: &str) -> Value {
    let kind = if project == "temporary" {
        "temporary"
    } else {
        "project"
    };
    json!({"id":id,"method":"task.start","params":{"engine":"acp-example"},
        "scope":{"id":project,"kind":kind,"rootPath":path,"runtimeWorkspaceRoots":[path]}})
}

#[tokio::test]
async fn version_arguments_and_frame_boundaries() {
    let version = Command::new(HOST).arg("--version").output().await.unwrap();
    assert_eq!(version.stdout, b"codexly-acp-host/1\n");
    assert!(
        !Command::new(HOST)
            .arg("relative")
            .status()
            .await
            .unwrap()
            .success()
    );
    let root = tempfile::tempdir().unwrap();
    for input in [
        b"{".as_slice(),
        b"[]\n",
        b"{\"id\":9007199254740992}\n",
        b"invalid\n",
    ] {
        let mut peer = Peer::new(root.path());
        peer.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(input)
            .await
            .unwrap();
        peer.finish(false).await;
    }
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":1,"method":"unknown"})).await;
    peer.finish(true).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
    );
}

#[tokio::test]
async fn project_task_is_persisted_before_reply_even_when_cancelled_after_put() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    db.call(
        "project.register",
        json!({"id":"p","name":"项目","path":root.path(),"createdAt":"2026-12-21"}),
    )
    .await
    .unwrap();
    let mut peer = Peer::new(root.path());
    peer.send(start(root.path(), 1, "p")).await;
    let read = peer.read().await;
    assert_eq!(read["operation"], "project.read");
    peer.send(db.acp_response(read).await).await;
    let put = peer.read().await;
    assert_eq!(put["operation"], "task.put");
    peer.send(json!({"cancelId":1})).await;
    peer.send(json!({"id":2,"method":"agents.progress"})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":2,"result":{"operations":[]}})
    );
    let task = &put["payload"];
    let id = task["id"].clone();
    assert_eq!(task["projectId"], "p");
    assert_eq!(task["status"], "idle");
    assert_eq!(task["sessionId"], Value::Null);
    let updated = task["updatedAt"].as_i64().unwrap();
    peer.send(db.acp_response(put).await).await;
    let response = peer.read().await;
    let saved = db.call("task.read", json!({"id":id})).await.unwrap();
    assert_eq!(saved["provider"], "acp-example");
    assert_eq!(saved["updatedAt"].as_f64(), Some(updated as f64));
    assert_eq!(
        response,
        json!({"id":1,"result":{"id":id,"projectId":"p","title":"新聊天",
        "engine":"acp-example","pinned":false,"workspacePath":saved["cwd"],
        "updatedAt":jiff::Timestamp::from_second(updated).unwrap().to_string().replace('Z',".000Z")}})
    );
    let params = json!({"taskId":id});
    let denied = read_history(&mut peer, &db, root.path(), "temporary", params.clone()).await;
    assert!(denied["error"].is_string());
    let page = read_history(&mut peer, &db, root.path(), "p", params).await;
    assert_eq!(page["snapshotProjectId"], "p", "{page}");
    assert_eq!(page["result"]["title"], "新聊天");
    assert_eq!(page["result"]["turns"], json!([]));
    assert_eq!(page["result"]["writeAccess"], "writable");
    peer.finish(true).await;
}

#[tokio::test]
async fn cancellation_discards_late_reads_and_rejections_are_redacted() {
    let root = tempfile::tempdir().unwrap();
    let mut peer = Peer::new(root.path());
    peer.send(start(root.path(), 1, "p")).await;
    let read = peer.read().await;
    peer.send(json!({"cancelId":1})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    peer.send(start(root.path(), 1, "temporary")).await;
    let first = peer.read().await;
    assert_eq!(first["operation"], "task.put");
    assert_eq!(first["payload"]["projectId"], Value::Null);
    peer.send(start(root.path(), 2, "temporary")).await;
    let second = peer.read().await;
    peer.send(json!({"catalogId":second["catalogId"],"error":"private path"}))
        .await;
    assert_eq!(
        peer.read().await,
        json!({"id":2,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    peer.send(json!({"catalogId":read["catalogId"],"result":{"id":"p","path":root.path()}}))
        .await;
    peer.send(json!({"catalogId":first["catalogId"],"result":first["payload"]}))
        .await;
    assert_eq!(peer.read().await["result"]["id"], first["payload"]["id"]);
    peer.finish(true).await;
}

#[tokio::test]
async fn invalid_scope_engine_and_workspace_never_reach_task_put() {
    let root = tempfile::tempdir().unwrap();
    let mut peer = Peer::new(root.path());
    for (field, value) in [
        ("/params/engine", json!("acp-../")),
        ("/scope/id", json!("p")),
        (
            "/params/workspacePath",
            json!(root.path().parent().unwrap()),
        ),
    ] {
        let mut request = start(root.path(), 1, "temporary");
        request["params"]["workspacePath"] = json!(root.path());
        *request.pointer_mut(field).unwrap() = value;
        peer.send(request).await;
        assert_eq!(
            peer.read().await,
            json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
        );
    }
    peer.send(start(root.path(), 2, "p")).await;
    let read = peer.read().await;
    peer.send(
        json!({"catalogId":read["catalogId"],"result":{"id":"p","path":root.path().parent()}}),
    )
    .await;
    assert_eq!(
        peer.read().await,
        json!({"id":2,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn input_budget_excludes_lf_and_rejects_oversized_unterminated_frames() {
    let root = tempfile::tempdir().unwrap();
    let mut peer = Peer::new(root.path());
    let mut bytes = br#"{"id":1,"method":"agents.progress"}"#.to_vec();
    bytes.resize(8 * 1024 * 1024, b' ');
    bytes.push(b'\n');
    peer.child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(&bytes)
        .await
        .unwrap();
    assert_eq!(peer.read().await["id"], 1);
    *bytes.last_mut().unwrap() = b' ';
    peer.child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(&bytes)
        .await
        .unwrap();
    // 输入保持打开，越界时必须主动断开。
    let _input = peer.child.stdin.take();
    let status = timeout(Duration::from_secs(5), peer.child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(!status.success());
}

#[tokio::test]
async fn slow_reader_allows_control_and_cancellation_during_large_catalog_writes() {
    let root = tempfile::tempdir().unwrap();
    let mut peer = Peer::new(root.path());
    // project.read 回传标识符，借此构造合法单帧但总量超过输出预算的目录调用。
    let project = "p".repeat(5 * 1024 * 1024);
    for id in 1..=5 {
        peer.send(start(root.path(), id, &project)).await;
    }
    peer.send(json!({"cancelId":5})).await;
    let mut stop = start(root.path(), 6, "temporary");
    stop["method"] = json!("prompt.stop");
    stop["params"] = json!({"idempotencyKey":"stop-before-start"});
    peer.send(stop).await;
    let first = peer.read_with_timeout(15).await;
    assert_eq!(first["operation"], "project.read");
    // 取消的读取不能再送往目录。控制回执可以先于仍在等输出空间的普通请求返回。
    let mut calls = vec![first["catalogId"].clone()];
    let mut replies = Vec::new();
    for _ in 0..5 {
        let frame = peer.read_with_timeout(15).await;
        if frame["catalogId"].is_number() {
            assert_eq!(
                frame["payload"]["id"].as_str().map(str::len),
                Some(project.len())
            );
            calls.push(frame["catalogId"].clone());
        } else {
            replies.push(frame);
        }
    }
    assert_eq!(
        replies,
        [
            json!({"id":6,"result":{}}),
            json!({"id":5,"error":"ACP_HOST_REQUEST_FAILED"})
        ]
    );
    assert_eq!(calls.len(), 4);
    for id in calls {
        peer.send(json!({"catalogId":id,"error":"not found"})).await;
    }
    let mut ids = Vec::new();
    for _ in 0..4 {
        ids.push(peer.read().await["id"].as_i64().unwrap());
    }
    ids.sort_unstable();
    assert_eq!(ids, [1, 2, 3, 4]);
    peer.finish(true).await;
}

#[tokio::test]
async fn slow_reader_preserves_capacity_replies_and_can_cancel_after_the_burst() {
    let root = tempfile::tempdir().unwrap();
    let mut peer = Peer::new(root.path());
    for id in 1..=32 {
        peer.send(start(root.path(), id, "p")).await;
        assert_eq!(peer.read().await["operation"], "project.read");
    }
    // 先让父进程暂停读取，连续写入超过管道和输出队列总容量的回执请求。
    // 读写端必须能互相让出，不能等写完所有请求才恢复读取。
    let mut input = peer.child.stdin.take().unwrap();
    let mut requests = String::new();
    for id in 33..=8192 {
        requests.push_str(&format!("{{\"id\":{id},\"method\":\"agents.progress\"}}\n"));
    }
    requests.push_str("{\"cancelId\":32}\n");
    let write = input.write_all(requests.as_bytes());
    let read = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        for id in 33..=8192 {
            assert_eq!(
                peer.read().await,
                json!({"id":id,"error":"ACP_HOST_CAPACITY"})
            );
        }
        assert_eq!(peer.read().await["id"], 32);
    };
    let (sent, ()) = timeout(Duration::from_secs(15), async { tokio::join!(write, read) })
        .await
        .unwrap();
    sent.unwrap();
    peer.child.stdin = Some(input);
    peer.send(json!({"id":8193,"method":"agents.progress"}))
        .await;
    assert_eq!(peer.read().await["result"], json!({"operations":[]}));
    peer.finish(true).await;
}

#[tokio::test]
async fn capacity_rejection_does_not_block_cancellation_or_allow_duplicate_ids() {
    let root = tempfile::tempdir().unwrap();
    let mut peer = Peer::new(root.path());
    for id in 1..=32 {
        peer.send(start(root.path(), id, "p")).await;
        assert_eq!(peer.read().await["operation"], "project.read");
    }
    peer.send(json!({"id":33,"method":"agents.progress"})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":33,"error":"ACP_HOST_CAPACITY"})
    );
    peer.send(json!({"cancelId":32})).await;
    assert_eq!(peer.read().await["id"], 32);
    peer.send(json!({"id":33,"method":"agents.progress"})).await;
    assert_eq!(peer.read().await["result"], json!({"operations":[]}));
    peer.send(start(root.path(), 1, "p")).await;
    peer.finish(false).await;
}

#[tokio::test]
async fn project_allows_registered_worktree_but_not_an_arbitrary_subdirectory() {
    let root = tempfile::tempdir().unwrap();
    for args in [
        &["init", "-q"][..],
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--no-gpg-sign",
            "--allow-empty",
            "-qm",
            "initial",
        ],
        &["worktree", "add", "-q", "--detach", "linked tree"],
    ] {
        assert!(
            Command::new("git")
                .current_dir(root.path())
                .args(args)
                .status()
                .await
                .unwrap()
                .success()
        );
    }
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "acp-example", "settings-preview", true);
    let mut peer = Peer::new(root.path());
    let ordinary = root.path().join("ordinary");
    std::fs::create_dir(&ordinary).unwrap();
    for path in [ordinary, root.path().join("linked tree")] {
        let mut preview = start(&path, 2, "p");
        preview["method"] = json!("settings.preview");
        preview["params"]["values"] = json!({});
        peer.send(preview).await;
        let read = peer.read().await;
        assert_eq!(read["operation"], "project.read");
        peer.send(json!({"catalogId":read["catalogId"],"result":{"id":"p","path":root.path()}}))
            .await;
        let frame = peer.read().await;
        if path.ends_with("ordinary") {
            assert!(frame["error"].is_string());
            assert!(!dir.join("methods").exists());
        } else {
            assert_eq!(frame["operation"], "acp.session.background", "{frame}");
            peer.send(json!({"catalogId":frame["catalogId"],"result":true}))
                .await;
            let page = peer.read().await;
            assert_eq!(page["result"]["values"]["pick"], "a", "{page}");
            assert!(page["result"].get("availableCommands").is_none());
            assert_eq!(
                Path::new(
                    std::fs::read_to_string(dir.join("methods.cwd"))
                        .unwrap()
                        .trim()
                )
                .canonicalize()
                .unwrap(),
                path.canonicalize().unwrap()
            );
        }
        let mut frame = start(root.path(), 1, "p");
        frame["params"]["workspacePath"] = json!(path);
        peer.send(frame).await;
        let read = peer.read().await;
        assert_eq!(read["operation"], "project.read");
        peer.send(json!({"catalogId":read["catalogId"],"result":{"id":"p","path":root.path()}}))
            .await;
        let response = peer.read().await;
        if path.ends_with("ordinary") {
            assert_eq!(response["error"], "ACP_HOST_REQUEST_FAILED");
        } else {
            assert_eq!(response["operation"], "task.put");
            assert_eq!(
                response["payload"]["cwd"],
                codexly_service::local_catalog::project_path(&path.canonicalize().unwrap())
            );
            peer.send(json!({"catalogId":response["catalogId"],"result":response["payload"]}))
                .await;
            assert_eq!(
                peer.read().await["result"]["workspacePath"],
                response["payload"]["cwd"]
            );
        }
    }
    peer.finish(true).await;
}

impl Peer {
    async fn task_reply(&mut self, db: &LocalCatalog) -> Value {
        loop {
            let frame = self.read().await;
            if frame.get("catalogId").is_none() {
                return frame;
            }
            self.send(db.acp_response(frame).await).await;
        }
    }

    // 模型缓存由后台独立写入，其目录回执可以穿插在任意两个前台帧之间。
    async fn read_task_frame(&mut self, db: &LocalCatalog) -> Value {
        loop {
            let frame = self.read().await;
            if frame["payload"]["key"] != "acp-config-cache:acp-custom" {
                return frame;
            }
            self.send(db.acp_response(frame).await).await;
        }
    }

    async fn agents(&mut self, db: &LocalCatalog, method: &str, params: Value) -> Value {
        self.send(json!({"id":7,"method":method,"params":params}))
            .await;
        let frame = self.task_reply(db).await;
        assert_eq!(frame["id"], 7);
        frame
    }
}

#[tokio::test]
async fn registration_keeps_private_values_and_removal_only_retires_owned_files() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let external = root.path().join("outside agent");
    std::fs::write(&external, "external").unwrap();
    let mut peer = Peer::new(root.path());
    let mut registration = json!({"engine":"codex","name":"本地","command":external,"args":["--acp"],"enabled":true,"env":{"TOKEN":"private-value"}});
    let page = peer
        .agents(
            &db,
            "agents.configure",
            json!({"registration":registration}),
        )
        .await;
    let agents = page["result"]["agents"].as_array().unwrap();
    assert_eq!(
        agents
            .iter()
            .map(|v| v["engine"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["codex", "acp-antigravity-acp", "acp-codefree-o"]
    );
    assert!(agents.iter().all(|v| v["version"].is_string()));
    assert_eq!(agents[0]["enabled"], false);
    assert_eq!(agents[0]["environmentKeys"], json!(["TOKEN"]));
    assert!(!page.to_string().contains("private-value"));
    registration.as_object_mut().unwrap().remove("env");
    let result = peer
        .agents(
            &db,
            "agents.configure",
            json!({"registration":registration}),
        )
        .await;
    assert_eq!(result["result"]["agents"][0]["enabled"], true);
    assert!(!result.to_string().contains("private-value"));
    registration["name"] = json!("改名");
    registration["enabled"] = json!(false);
    let result = peer
        .agents(
            &db,
            "agents.configure",
            json!({"registration":registration}),
        )
        .await;
    assert_eq!(result["result"]["agents"][0]["name"], "改名");
    let record = dir.join("codex.json");
    assert!(
        std::fs::read_to_string(&record)
            .unwrap()
            .contains("private-value")
    );
    let runtime = dir.join("runtimes/codex");
    std::fs::create_dir_all(&runtime).unwrap();
    let removed = peer
        .agents(&db, "agents.remove", json!({"engine":"codex"}))
        .await;
    assert_eq!(removed["result"]["agents"][0]["installed"], false);
    assert!(!runtime.exists());
    assert_eq!(std::fs::read_to_string(external).unwrap(), "external");
    assert_eq!(
        serde_json::from_slice::<Value>(&std::fs::read(record).unwrap()).unwrap(),
        json!({"engine":"codex","removed":true})
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn discovery_uses_aliases_migrates_legacy_and_respects_tombstones() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let bin = root.path().join("bin space");
    let dir = root.path().join("宿主 data/agents");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    for name in ["codex-acp", "codex", "agy", "codefree-o-acp"] {
        let file = bin
            .join(name)
            .with_extension(std::env::consts::EXE_EXTENSION);
        std::fs::write(&file, "unused").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    let agy = dir.join("acp-antigravity-acp.json");
    std::fs::write(&agy,r#"{"engine":"acp-antigravity-acp","name":"旧入口","command":"legacy","args":[],"enabled":true,"env":{"KEY":"private-value"}}"#).unwrap();
    let mut peer = Peer::new(root.path());
    let cached = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    assert_eq!(cached["result"]["agents"][0]["installed"], false);
    peer.send(json!({"id":7,"method":"agents.list"})).await;
    let read = peer.read().await;
    assert_eq!(read["operation"], "acp.storage.read");
    peer.send(json!({"id":8,"method":"agents.progress"})).await;
    let progress = peer.read().await;
    assert_eq!(
        progress["result"]["discovery"],
        json!({"checked":1,"total":3})
    );
    assert_eq!(progress["result"]["operations"][0]["action"], "automatic");
    peer.send(db.acp_response(read).await).await;
    let page = loop {
        let frame = peer.read().await;
        if frame.get("id").is_some() {
            break frame;
        }
        peer.send(db.acp_response(frame).await).await;
    };
    let rows = &page["result"]["agents"];
    assert_eq!(rows[0]["installed"], true);
    assert_eq!(rows[0]["enabled"], false);
    assert_eq!(rows[0]["setupPending"], true);
    assert_eq!(rows[0]["args"], json!(["app-server"]));
    assert_eq!(rows[0]["version"], "0.180.0");
    assert!(
        Path::new(rows[0]["command"].as_str().unwrap())
            .file_stem()
            .unwrap()
            == "codex"
    );
    assert_eq!(rows.as_array().unwrap().len(), 3);
    assert_eq!(rows[1]["args"], json!(["acp"]));
    assert_eq!(rows[1]["enabled"], true);
    assert_eq!(rows[1]["name"], "旧入口");
    assert!(
        std::fs::read_to_string(agy)
            .unwrap()
            .contains("private-value")
    );
    assert_eq!(rows[2]["detected"], true);
    assert_eq!(rows[2]["installed"], true);
    peer.agents(&db, "agents.remove", json!({"engine":"codex"}))
        .await;
    let page = peer
        .agents(&db, "agents.list", json!({"refresh":true}))
        .await;
    assert_eq!(page["result"]["agents"][0]["installed"], false);
    peer.finish(true).await;
}

#[tokio::test]
async fn existing_third_party_records_survive_but_corruption_and_untrusted_input_fail_closed() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut peer = Peer::new(root.path());
    let input =
        json!({"engine":"acp-other","command":"other","name":"other","args":[],"enabled":false});
    for v in [
        input.clone(),
        json!({"engine":"codex","command":"x","name":"x","args":[],"enabled":true,"env":{"bad-key":"v"}}),
    ] {
        assert_eq!(
            peer.agents(&db, "agents.configure", json!({"registration":v}))
                .await["error"],
            "ACP_HOST_REQUEST_FAILED"
        );
    }
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("acp-other.json");
    std::fs::write(&path, input.to_string()).unwrap();
    let page = peer
        .agents(&db, "agents.configure", json!({"registration":input}))
        .await;
    assert_eq!(page["result"]["agents"][3]["engine"], "acp-other");
    std::fs::write(&path, "private malformed config").unwrap();
    let page = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    assert_eq!(
        page["error"],
        "ACP_AGENT_INSTALL_FAILED:读取 ACP Agent 目录失败"
    );
    assert_eq!(
        peer.agents(&db, "agents.remove", json!({"engine":"acp-other"}))
            .await["error"],
        "ACP_HOST_REQUEST_FAILED"
    );
    assert_eq!(
        std::fs::read_to_string(path).unwrap(),
        "private malformed config"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn storage_lock_blocks_concurrent_host_and_recovers_after_owner_exit() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let mut first = Peer::new(root.path());
    let mut second = Peer::new(root.path());
    let params = json!({"registration":{"engine":"acp-antigravity-acp","name":"local","command":"local","args":[],"enabled":false}});
    first
        .send(json!({"id":1,"method":"agents.configure","params":params}))
        .await;
    let read = first.read().await;
    let key = read["payload"].clone();
    first.send(db.acp_response(read).await).await;
    let claim = first.read().await;
    assert_eq!(db.acp_response(claim).await["result"], true);
    assert_eq!(
        second.agents(&db, "agents.configure", params.clone()).await["error"],
        "ACP_HOST_REQUEST_FAILED"
    );
    first.finish(true).await;
    let result = second.agents(&db, "agents.configure", params).await;
    assert_eq!(result["result"]["agents"][1]["installed"], true);
    assert_eq!(db.call("acp.storage.read", key).await.unwrap(), Value::Null);
    second.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn shell_discovery_is_lazy_and_removal_rejects_redirected_runtimes() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = tempfile::tempdir().unwrap();
    mark_removed(root.path(), &["acp-codefree-o", "acp-antigravity-acp"]);
    let db = LocalCatalog::at(root.path()).unwrap();
    let shell = root.path().join("test-shell");
    // 即使 CI 没有控制终端，Linux 也应能验证探测进程已脱离宿主会话并独占进程组。
    std::fs::write(
        &shell,
        r#"#!/bin/sh
if [ -r /proc/self/stat ]; then
  read -r pid name state parent group session rest < /proc/self/stat
  [ "$session" = "$pid" ] && [ "$group" = "$pid" ] || exit 1
fi
if [ "$0" = "$HOME/test-shell" ]; then echo probe >> "$HOME/probes"; else echo launched >> "$HOME/launches"; fi
printf 'startup noise\036relative:%s\037' "$HOME/shell bin"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();
    let bin = root.path().join("shell bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::copy(&shell, bin.join("codex")).unwrap();
    let mut peer = Peer::new(root.path());
    let dir = root.path().join("宿主 data/agents");
    let page = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    assert_eq!(page["result"]["agents"][0]["installed"], false);
    let page = peer.agents(&db, "agents.list", json!({})).await;
    assert_eq!(
        page["result"]["agents"][0]["command"],
        json!(bin.canonicalize().unwrap().join("codex"))
    );
    let probes = || {
        std::fs::read_to_string(root.path().join("probes"))
            .unwrap()
            .lines()
            .count()
    };
    assert_eq!(probes(), 1);
    peer.agents(&db, "agents.list", json!({"refresh":true}))
        .await;
    assert_eq!(probes(), 2);
    assert!(!root.path().join("launches").exists());
    let bin = bin.join("redirected");
    std::fs::create_dir_all(bin.join("codex")).unwrap();
    symlink(&bin, dir.join("runtimes")).unwrap();
    let result = peer
        .agents(&db, "agents.remove", json!({"engine":"codex"}))
        .await;
    assert_eq!(result["error"], "ACP_HOST_REQUEST_FAILED");
    assert!(bin.join("codex").is_dir());
    let page = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    assert_eq!(page["result"]["agents"][0]["installed"], true);
    peer.finish(true).await;
}

#[tokio::test]
async fn busy_registration_does_not_prevent_discovering_other_agents() {
    let root = tempfile::tempdir().unwrap();
    mark_removed(root.path(), &["acp-codefree-o"]);
    let db = LocalCatalog::at(root.path()).unwrap();
    let bin = root.path().join("bin space");
    std::fs::create_dir_all(&bin).unwrap();
    for name in ["codex", "agy"] {
        let file = bin
            .join(name)
            .with_extension(std::env::consts::EXE_EXTENSION);
        std::fs::write(&file, "unused").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    let mut peer = Peer::new(root.path());
    let key = format!(
        "agents:{}",
        root.path()
            .join("宿主 data")
            .join("agents")
            .join("codex")
            .display()
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":key,"owner":"busy","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    let page = peer.agents(&db, "agents.list", json!({})).await;
    assert_eq!(page["result"]["agents"][1]["installed"], true);
    assert_eq!(page["result"]["agents"][0]["installed"], false);
    assert!(page["result"]["agents"][0]["error"].is_string());
    assert_eq!(
        db.call("acp.storage.release", json!({"key":key,"owner":"busy"}))
            .await
            .unwrap(),
        true
    );
    let page = peer
        .agents(&db, "agents.list", json!({"refresh":true}))
        .await;
    assert_eq!(page["result"]["agents"][0]["installed"], true);
    assert!(page["result"]["agents"][0].get("error").is_none());
    peer.finish(true).await;
}

#[cfg(windows)]
#[tokio::test]
async fn windows_npm_install_runs_the_script_in_a_path_with_spaces() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    let db = LocalCatalog::at(path).unwrap();
    let bin = path.join("测试 npm");
    let scripts = bin.join("node_modules/npm/bin");
    std::fs::create_dir_all(&scripts).unwrap();
    std::fs::write(bin.join("npm.cmd"), "").unwrap();
    // 让真实 Node 加载隔离的 npm 入口。两次都主动报错，确认切源前后均已进入脚本。
    let calls = scripts.join("calls");
    std::fs::write(
        scripts.join("npm-cli.js"),
        r#"require("node:fs").appendFileSync(__dirname + "/calls", process.argv[2] + "\n");
           process.exitCode = 1;"#,
    )
    .unwrap();
    let node = node_executable();
    let search = std::env::join_paths([bin.as_path(), Path::new(&node).parent().unwrap()]).unwrap();
    let mut peer = Peer::with_path(
        Command::new(HOST),
        path,
        "",
        &path.join("宿主 data"),
        Path::new(&search),
    );
    let result = peer
        .agents(&db, "agents.install", json!({"engine":"codex"}))
        .await;
    assert!(result.get("error").is_some(), "{result}");
    assert_eq!(
        std::fs::read_to_string(calls).unwrap(),
        "install\ninstall\n"
    );
    peer.finish(true).await;
}

#[cfg(unix)]
fn npm_fixture(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let bin = path.join("bin space");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(
        bin.join("node"),
        r#"#!/bin/sh
set -eu
if [ "$1" = "--require" ]; then test -s "$2"; shift 2; fi
exec /bin/sh "$@"
"#,
    )
    .unwrap();
    std::fs::write(bin.join("npm"),r#"#!/bin/sh
set -eu
echo "$@" >> "$HOME/calls"
if [ -f "$HOME/wait" ]; then exec /bin/sleep 60; fi
if [ -f "$HOME/fallback" ]; then
  case "$*" in *registry.npmjs.org*) echo bad > partial; exit 1;; esac
  test ! -e partial
fi
while [ "$1" != "--" ]; do shift; done
shift
if [ "$1" = "./agent.tgz" ]; then
  dest=node_modules/@bryanhu/codefree-o-acp
  /bin/mkdir -p "$dest"
  /usr/bin/tar -xzf "$1" -C "$dest" --strip-components=1
  if [ -f "$HOME/broken" ]; then echo "{}" > "$dest/package.json"; fi
  exit 0
fi
name=${1%@*}
version=${1##*@}
if [ -f "$HOME/broken" ]; then version=0.0.0; fi
/bin/mkdir -p "node_modules/$name"
printf '{"name":"%s","version":"%s","bin":{"agent":"index.js"}}' "$name" "$version" > "node_modules/$name/package.json"
if [ -d "$HOME/dependencies" ]; then
  /bin/cp -R "$HOME/dependencies/." node_modules/@openai/
  echo ok > "node_modules/$name/index.js"
else
  echo ok > "node_modules/$name/index.js"
fi
"#).unwrap();
    for name in ["node", "npm"] {
        std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}

#[tokio::test]
async fn unknown_cannot_be_installed_or_registered() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let mut peer = Peer::new(root.path());
    let result = peer
        .agents(&db, "agents.install", json!({"engine":"unknown"}))
        .await;
    assert_eq!(
        result["error"],
        "ACP_AGENT_INSTALL_FAILED:仅支持安装精选 Agent"
    );
    let registration =
        json!({"engine":"unknown","name":"Unknown","command":"unknown","args":[],"enabled":false});
    let result = peer
        .agents(
            &db,
            "agents.configure",
            json!({"registration":registration}),
        )
        .await;
    assert_eq!(result["error"], "ACP_HOST_REQUEST_FAILED");
    let dir = root.path().join("宿主 data/agents");
    let path = dir.join("unknown.json");
    assert!(!path.exists());

    // 旧版登记即使仍标为启用，也不应重新成为第三方 Agent 或被直接启动。
    let legacy = register_peer(&dir, "unknown", "normal", true);
    let original = std::fs::read(&path).unwrap();
    let page = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    assert!(
        page["result"]["agents"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["engine"] != "unknown")
    );
    assert!(
        peer.agents(&db, "agents.configure", json!({"registration":legacy}))
            .await["error"]
            .is_string()
    );
    assert!(
        peer.agents(&db, "agent.inspect", json!({"engine":"unknown"}))
            .await["error"]
            .is_string()
    );
    assert!(
        task_request(
            &mut peer,
            &db,
            root.path(),
            "temporary",
            "task.start",
            json!({"engine":"unknown"})
        )
        .await["error"]
            .is_string()
    );
    assert_eq!(std::fs::read(path).unwrap(), original);
    assert!(!dir.join("methods").exists());
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn npm_install_retries_in_clean_revision_and_failed_repair_preserves_record() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    std::fs::write(root.path().join("fallback"), "").unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"acp-codefree-o"});
    let result = peer.agents(&db, "agents.install", params.clone()).await;
    let row = &result["result"]["agents"][2];
    assert_eq!(row["installed"], true, "{result}");
    assert_eq!(row["enabled"], false);
    assert_eq!(row["setupPending"], true);
    assert_eq!(row["version"], row["installedVersion"]);
    let dir = root.path().join("宿主 data/agents");
    let runtime = dir.join("runtimes/acp-codefree-o");
    let file = dir.join("acp-codefree-o.json");
    let before = std::fs::read(&file).unwrap();
    let second = peer.agents(&db, "agents.install", params.clone()).await;
    assert_eq!(second, result);
    let calls = std::fs::read_to_string(root.path().join("calls")).unwrap();
    assert_eq!(calls.lines().count(), 2);
    assert!(calls.contains("registry.npmmirror.com"));
    assert!(
        calls
            .lines()
            .all(|line| line.contains("--@bryanhu:registry="))
    );
    assert!(
        calls
            .lines()
            .all(|line| line.contains("--include=optional"))
    );
    std::fs::remove_file(row["args"][0].as_str().unwrap()).unwrap();
    std::fs::write(root.path().join("broken"), "").unwrap();
    let failed = peer.agents(&db, "agents.install", params.clone()).await;
    assert!(
        failed["error"]
            .as_str()
            .unwrap()
            .starts_with("ACP_AGENT_INSTALL_FAILED:")
    );
    assert_eq!(std::fs::read(&file).unwrap(), before);
    assert_eq!(runtime.read_dir().unwrap().count(), 1);
    std::fs::remove_file(root.path().join("broken")).unwrap();
    let repaired = peer.agents(&db, "agents.install", params).await;
    let new_entry = &repaired["result"]["agents"][2]["args"][0];
    assert_ne!(*new_entry, row["args"][0]);
    assert!(Path::new(new_entry.as_str().unwrap()).is_file());
    let failed = peer
        .agents(&db, "agents.install", json!({"engine":"codex"}))
        .await;
    assert!(
        failed["error"]
            .as_str()
            .unwrap()
            .starts_with("ACP_AGENT_INSTALL_FAILED:")
    );
    assert!(!dir.join("codex.json").exists());
    let calls = std::fs::read_to_string(root.path().join("calls")).unwrap();
    let install = calls
        .lines()
        .find(|line| line.contains("@openai/codex@0.180.0"))
        .unwrap();
    assert!(install.contains("--@openai:registry="));
    assert!(!install.contains("codex-acp"), "{install}");
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn npm_install_reports_live_tarball_bytes_and_resets_when_idle() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    let bin = root.path().join("bin space");
    let node = std::process::Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    std::fs::remove_file(bin.join("node")).unwrap();
    std::os::unix::fs::symlink(
        String::from_utf8(node.stdout).unwrap().trim(),
        bin.join("node"),
    )
    .unwrap();
    std::fs::write(
        bin.join("npm"),
        r#"
const http = require("node:http");
const fs = require("node:fs");
const home = process.env.HOME;
const server = http.createServer((req,res) => {
  res.setHeader("Content-Length", "100");
  res.write(Buffer.alloc(50));
  const timer = setInterval(() => {
    if (!fs.existsSync(home + "/finish")) return;
    clearInterval(timer);
    res.end(Buffer.alloc(50));
  }, 20);
});
server.listen(0,"127.0.0.1",() => {
  console.log("x".repeat(100000));
  http.get("http://127.0.0.1:" + server.address().port + "/pkg.tgz?private", res => res.resume());
});
"#,
    )
    .unwrap();
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":1,"method":"agents.install","params":{"engine":"acp-codefree-o"}}))
        .await;
    for _ in 0..2 {
        let frame = peer.read().await;
        peer.send(db.acp_response(frame).await).await;
    }
    for expected in [
        json!({"stage":"downloading","received":50,"total":100}),
        json!({"stage":"installing"}),
    ] {
        timeout(Duration::from_secs(5), async {
            loop {
                peer.send(json!({"id":2,"method":"agents.progress"})).await;
                let frame = peer.read().await;
                assert_eq!(frame["id"], 2, "{frame}");
                if frame["result"]["operations"][0]["progress"] == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap();
        std::fs::write(root.path().join("finish"), "").unwrap();
    }
    peer.send(json!({"cancelId":1})).await;
    let frame = peer.read().await;
    assert_eq!(frame["operation"], "acp.storage.release");
    peer.send(db.acp_response(frame).await).await;
    assert!(peer.read().await["error"].is_string());
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn cancelled_install_releases_lock_and_discards_staging() {
    cancel_install(false).await;
    cancel_install(true).await;
}

#[cfg(unix)]
async fn cancel_install(automatic: bool) {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    std::fs::write(root.path().join("wait"), "").unwrap();
    let mut peer = Peer::new(root.path());
    if automatic {
        mark_removed(root.path(), &["codex", "acp-antigravity-acp"]);
        let bin = root.path().join("bin space");
        std::fs::copy(bin.join("node"), bin.join("codefree-o")).unwrap();
        peer.send(json!({"id":1,"method":"agents.list"})).await;
    } else {
        peer.send(json!({"id":1,"method":"agents.install","params":{"engine":"acp-codefree-o"}}))
            .await;
    }
    for _ in 0..2 {
        let frame = peer.read().await;
        peer.send(db.acp_response(frame).await).await;
    }
    timeout(Duration::from_secs(5), async {
        while !root.path().join("calls").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.send(json!({"id":2,"method":"agents.progress"})).await;
    assert_eq!(
        peer.read().await["result"]["operations"][0]["progress"]["stage"],
        "installing"
    );
    peer.send(json!({"cancelId":1})).await;
    let frame = peer.read().await;
    assert_eq!(frame["operation"], "acp.storage.release");
    let reply = db.acp_response(frame).await;
    assert_eq!(reply["result"], true);
    peer.send(reply).await;
    assert!(peer.read().await["error"].is_string());
    let dir = root.path().join("宿主 data/agents");
    assert!(!dir.join("acp-codefree-o.json").exists());
    assert_eq!(
        dir.join("runtimes/acp-codefree-o")
            .read_dir()
            .unwrap()
            .count(),
        0
    );
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn staged_version_is_bound_to_original_revision_and_application_start_time() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    let dir = root.path().join("宿主 data/agents");
    let file = dir.join("acp-codefree-o.json");
    let mut peer = Peer::new(root.path());
    let page = peer
        .agents(&db, "agents.install", json!({"engine":"acp-codefree-o"}))
        .await;
    peer.finish(true).await;
    let mut old: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    old["managed"]["version"] = json!("0.1.0");
    old.as_object_mut().unwrap().shift_remove("setupPending");
    old["enabled"] = json!(true);
    old["env"] = json!({"TOKEN":"hidden"});
    std::fs::write(&file, old.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    loop {
        let frame = peer.read().await;
        let done = frame["operation"] == "acp.storage.release";
        peer.send(db.acp_response(frame).await).await;
        if done {
            break;
        }
    }
    let cached = json!({"cached":true});
    let current = peer.agents(&db, "agents.list", cached.clone()).await;
    assert_eq!(current["result"]["agents"][2]["installedVersion"], "0.1.0");
    peer.finish(true).await;
    let mut restarted = Peer::started(root.path(), "1");
    assert_eq!(
        restarted.agents(&db, "agents.list", cached.clone()).await,
        current
    );
    restarted.finish(true).await;
    let mut next = Peer::started(root.path(), "4102444800000");
    let after = next.agents(&db, "agents.list", cached).await;
    let active = &after["result"]["agents"][2];
    assert_eq!(
        active["installedVersion"],
        page["result"]["agents"][2]["version"]
    );
    assert_ne!(active["args"], old["args"]);
    assert_eq!(active["environmentKeys"], json!(["TOKEN"]));
    assert_eq!(
        serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(),
        old
    );
    next.finish(true).await;
}

#[tokio::test]
async fn startup_retires_superseded_runtimes_only_without_other_hosts() {
    use std::fs;
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let engine = "acp-codefree-o";
    let runtime = dir.join("runtimes").join(engine);
    let install = |version: &str, target: &Path| {
        let revision = format!("revision-{}", uuid::Uuid::new_v4());
        let path = runtime.join(&revision);
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("agent.js"), "").unwrap();
        fs::create_dir_all(target).unwrap();
        let record = json!({"engine":engine,"name":"local","command":"node","enabled":true,
            "args":[path.join("agent.js")],"managed":{"version":version,"revision":revision}});
        fs::write(target.join(format!("{engine}.json")), record.to_string()).unwrap();
        path
    };
    let base = install("0.0.1", &dir);
    let slot = |version: &str| {
        runtime.join(format!(
            "ready-{}-{version}",
            base.file_name().unwrap().to_str().unwrap()
        ))
    };
    let old = install("0.0.2", &slot("0.0.2"));
    let pkg: Value = serde_json::from_str(include_str!(
        "../../../packages/codefree-o-acp/package.json"
    ))
    .unwrap();
    let version = pkg["version"].as_str().unwrap();
    let latest = install(version, &slot(version));
    let future = install("999.0.0", &slot("999.0.0"));
    let unknown = runtime.join("revision-personal");
    fs::create_dir(&unknown).unwrap();
    let npm = |dir: &Path| {
        let modules = dir.join("node_modules/@bryanhu/codefree-o-acp");
        fs::create_dir_all(&modules).unwrap();
        fs::write(modules.join("package.json"), "{}").unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"dependencies":{"@bryanhu/codefree-o-acp":"0.0.1"}}"#,
        )
        .unwrap();
    };
    npm(&runtime);
    let orphan = runtime.join(format!("revision-{}", uuid::Uuid::new_v4()));
    npm(&orphan);
    let custom = runtime.join(format!("revision-{}", uuid::Uuid::new_v4()));
    npm(&custom);
    fs::write(
        dir.join("acp-custom.json"),
        json!({"engine":"acp-custom","command":"node",
        "args":[custom.join("agent.js")],"enabled":false,"name":"custom"})
        .to_string(),
    )
    .unwrap();
    #[cfg(unix)]
    let outside = {
        let outside = root.path().join("outside");
        npm(&outside);
        std::os::unix::fs::symlink(
            &outside,
            runtime.join(format!("revision-{}", uuid::Uuid::new_v4())),
        )
        .unwrap();
        outside
    };
    let mut running = Peer::started(root.path(), "1");
    let cached = json!({"cached":true});
    let list = running.agents(&db, "agents.list", cached.clone()).await;
    assert_eq!(list["result"]["agents"][2]["installedVersion"], "0.0.1");
    let mut parallel = Peer::started(root.path(), "4102444800000");
    let list = parallel.agents(&db, "agents.list", cached.clone()).await;
    assert_eq!(list["result"]["agents"][2]["installedVersion"], version);
    assert!(old.exists() && slot("0.0.2").exists());
    parallel.finish(true).await;
    running.finish(true).await;

    let mut restarted = Peer::started(root.path(), "4102444800000");
    assert_eq!(restarted.agents(&db, "agents.list", cached).await, list);
    assert!(!old.exists() && !slot("0.0.2").exists());
    assert!(!orphan.exists() && !runtime.join("node_modules").exists());
    assert!(custom.join("node_modules").is_dir());
    #[cfg(unix)]
    assert!(outside.join("node_modules").is_dir());
    assert!(unknown.is_dir());
    for path in [base, latest, future] {
        assert!(path.join("agent.js").exists());
    }
    restarted.finish(true).await;
}

fn mark_removed(path: &Path, engines: &[&str]) {
    let dir = path.join("宿主 data/agents");
    std::fs::create_dir_all(&dir).unwrap();
    for engine in engines {
        std::fs::write(
            dir.join(format!("{engine}.json")),
            json!({"engine":engine,"removed":true}).to_string(),
        )
        .unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn native_cli_installs_pinned_adapter_without_enabling_until_authenticated() {
    let root = tempfile::tempdir().unwrap();
    mark_removed(root.path(), &["codex", "acp-antigravity-acp"]);
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    std::fs::write(root.path().join("fallback"), "").unwrap();
    let bin = root.path().join("bin space");
    std::fs::copy(bin.join("node"), bin.join("codefree-o")).unwrap();
    let mut peer = Peer::new(root.path());
    let page = peer.agents(&db, "agents.list", json!({})).await;
    let row = &page["result"]["agents"][2];
    assert_eq!(row["installed"], true, "{page}");
    assert_eq!(row["enabled"], false);
    // 未登录的 CodeFree O 不可借开关或伪造的配置完成请求进入工作区。
    let mut registration = json!({"engine":row["engine"],"name":row["name"],"command":row["command"],"args":row["args"],"enabled":true});
    for _ in 0..2 {
        let rejected = peer
            .agents(
                &db,
                "agents.configure",
                json!({"registration":registration}),
            )
            .await;
        assert!(rejected["error"].is_string(), "{rejected}");
        registration["completeSetup"] = json!(true);
    }
    assert!(
        row["args"][0]
            .as_str()
            .unwrap()
            .contains("@bryanhu/codefree-o-acp")
    );
    assert_eq!(row["version"], row["installedVersion"]);
    let calls = std::fs::read_to_string(root.path().join("calls")).unwrap();
    let expected = if cfg!(local_codefree) {
        "./agent.tgz".to_owned()
    } else {
        format!(
            "@bryanhu/codefree-o-acp@{}",
            row["version"].as_str().unwrap()
        )
    };
    assert_eq!(calls.lines().count(), 2);
    assert!(
        calls.lines().all(|line| line.ends_with(&expected)),
        "{calls}"
    );
    let runtime = root.path().join("宿主 data/agents/runtimes/acp-codefree-o");
    let revisions: Vec<_> = std::fs::read_dir(runtime).unwrap().collect();
    assert_eq!(revisions.len(), 1);
    let revision = revisions[0].as_ref().unwrap().path();
    assert!(!revision.join("agent.tgz").exists());
    assert!(!revision.join("npm-progress.cjs").exists());
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_clicks_share_the_same_installation() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    let mut peer = Peer::new(root.path());
    for id in 1..=2 {
        peer.send(json!({"id":id,"method":"agents.install","params":{"engine":"acp-codefree-o"}}))
            .await;
    }
    let mut results = Vec::new();
    while results.len() < 2 {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else {
            assert_eq!(frame["result"]["agents"][2]["installed"], true);
            results.push(frame["result"].clone());
        }
    }
    assert_eq!(results[0], results[1]);
    assert_eq!(
        std::fs::read_to_string(root.path().join("calls"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn connection_repair_rejects_registration_replaced_before_claim() {
    let root = tempfile::tempdir().unwrap();
    npm_fixture(root.path());
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    std::fs::create_dir_all(&dir).unwrap();
    let engine = "acp-codefree-o";
    let file = dir.join(format!("{engine}.json"));
    let original = json!({"engine":engine,"name":"旧版","command":root.path().join("codefree-o"),"args":[],"enabled":true});
    std::fs::write(&file, original.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":7,"method":"agent.inspect","params":{"engine":engine}}))
        .await;
    let read = peer.read().await;
    assert_eq!(read["operation"], "acp.storage.read");
    let removed = json!({"engine":engine,"removed":true}).to_string();
    std::fs::write(&file, &removed).unwrap();
    peer.send(db.acp_response(read).await).await;
    for op in ["acp.storage.claim", "acp.storage.release"] {
        let frame = peer.read().await;
        assert_eq!(frame["operation"], op);
        peer.send(db.acp_response(frame).await).await;
    }
    assert!(peer.read().await["error"].is_string());
    assert_eq!(std::fs::read_to_string(file).unwrap(), removed);
    assert!(!root.path().join("calls").exists());
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn connection_repairs_legacy_codefree_once_and_preserves_external_cli() {
    for managed in [false, true] {
        let root = tempfile::tempdir().unwrap();
        npm_fixture(root.path());
        let db = LocalCatalog::at(root.path()).unwrap();
        let dir = root.path().join("宿主 data/agents");
        std::fs::create_dir_all(&dir).unwrap();
        let engine = "acp-codefree-o";
        let file = dir.join(format!("{engine}.json"));
        let native = root.path().join("CLI space/codefree-o.exe");
        let mut original = json!({"engine":engine,"name":"旧版","command":native,"args":["serve"],"enabled":true,"env":{"EXTRA":"private"}});
        if managed {
            original["managed"] = json!({"version":"1.13.0","revision":"revision-00000000-0000-4000-8000-000000000001"});
        }
        std::fs::write(&file, original.to_string()).unwrap();
        let mut peer = Peer::new(root.path());
        let params = json!({"engine":engine});
        let broken = root.path().join("broken");
        std::fs::write(&broken, "").unwrap();
        let failed = peer.agents(&db, "agent.inspect", params.clone()).await;
        assert!(failed["error"].is_string(), "{failed}");
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            original.to_string()
        );
        std::fs::remove_file(broken).unwrap();
        for _ in 0..2 {
            let page = peer.agents(&db, "agent.inspect", params.clone()).await;
            assert_eq!(page["result"]["authStatus"]["kind"], "none", "{page}");
            assert!(!page.to_string().contains("private"));
        }
        let record: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        assert_eq!(record["name"], "旧版");
        assert_eq!(record["enabled"], true);
        assert_eq!(record["env"]["EXTRA"], "private");
        assert_eq!(
            record["env"]["CODEFREE_O_PATH"],
            if managed { Value::Null } else { json!(native) }
        );
        assert!(
            record["args"][0]
                .as_str()
                .unwrap()
                .contains("@bryanhu/codefree-o-acp")
        );
        assert_eq!(
            std::fs::read_to_string(root.path().join("calls"))
                .unwrap()
                .lines()
                .count(),
            2
        );
        peer.finish(true).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn connection_repairs_managed_codex_and_only_skips_missing_override_at_launch() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    npm_fixture(root.path());
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let file = dir.join("codex.json");
    let mut original = codex::register(&dir, "normal");
    let entry = dir.join("runtimes/codex/node_modules/@agentclientprotocol/codex-acp/index.js");
    let custom = root.path().join("custom codex");
    original["args"] = json!([entry]);
    original["env"]["CODEX_PATH"] = json!(custom);
    original["env"]["REAL_NODE"] = original["command"].clone();
    std::fs::write(&file, original.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex"});
    // 首次下载没有平台依赖，不得将损坏的修订写入登记。
    let failed = peer.agents(&db, "agent.inspect", params.clone()).await;
    assert!(
        failed["error"]
            .as_str()
            .unwrap()
            .starts_with("ACP_AGENT_INSTALL_FAILED:"),
        "{failed}"
    );
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        original.to_string()
    );

    let modules = root.path().join("dependencies");
    let (os, target) = if cfg!(target_os = "macos") {
        ("darwin", "apple-darwin")
    } else {
        ("linux", "unknown-linux-musl")
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let native = modules.join(format!("codex-{os}-{arch}"));
    let bin = native.join(format!("vendor/{}-{target}/bin", std::env::consts::ARCH));
    std::fs::create_dir_all(&bin).unwrap();
    let script = r#"#!/bin/sh
set -eu
test "$1" = app-server
echo "${CODEX_PATH:-missing}" > "$HOME/override"
exec "$REAL_NODE" "$HOME/宿主 data/agents/app server.mjs" "$@"
"#;
    std::fs::write(native.join("package.json"), "{}").unwrap();
    for name in ["codex", "codex-code-mode-host"] {
        let path = bin.join(name);
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    // 停用、启用都不修复或启动 CLI，显式连接时才修复并保留私有环境。
    let mut disabled = original.clone();
    disabled["enabled"] = json!(false);
    std::fs::write(&file, disabled.to_string()).unwrap();
    assert!(peer.agents(&db, "agent.inspect", params.clone()).await["error"].is_string());
    let enabled = peer
        .agents(&db, "agents.configure", json!({"registration":original}))
        .await;
    assert_eq!(enabled["result"]["agents"][0]["enabled"], true, "{enabled}");
    assert_eq!(enabled["result"]["agents"][0]["args"], original["args"]);
    assert!(!root.path().join("override").exists());
    let page = peer.agents(&db, "agent.inspect", params.clone()).await;
    assert_eq!(page["result"]["authStatus"]["kind"], "account", "{page}");
    let recorded_path = || {
        std::fs::read_to_string(root.path().join("override"))
            .unwrap()
            .trim()
            .to_owned()
    };
    assert_eq!(recorded_path(), "missing");
    let record: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(record["env"], original["env"]);
    assert_eq!(record["args"], json!(["app-server"]));
    assert!(Path::new(record["command"].as_str().unwrap()).ends_with("bin/codex"));
    assert_eq!(record["managed"]["version"], "0.180.0");
    assert!(record["managed"]["revision"].is_string());
    std::fs::write(&custom, script).unwrap();
    std::fs::set_permissions(&custom, std::fs::Permissions::from_mode(0o700)).unwrap();
    let page = peer.agents(&db, "agent.inspect", params).await;
    assert_eq!(page["result"]["authStatus"]["kind"], "account", "{page}");
    assert_eq!(recorded_path(), custom.display().to_string());
    assert_eq!(
        std::fs::read_to_string(root.path().join("calls"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    peer.finish(true).await;
    // 旧登记的 2.x 是适配器版本。内置 CLI 已符合要求时，不运行旧脚本、不重装也不覆盖磁盘登记。
    let revision = record["managed"]["revision"].as_str().unwrap();
    let adapter = dir
        .join("runtimes/codex")
        .join(revision)
        .join("node_modules/@agentclientprotocol/codex-acp/dist/index.js");
    std::fs::create_dir_all(adapter.parent().unwrap()).unwrap();
    std::fs::write(&adapter, "process.exit(1)").unwrap();
    std::fs::remove_file(&custom).unwrap();
    let mut legacy = record;
    legacy["command"] = json!(node_executable());
    legacy["args"] = json!([adapter]);
    legacy["managed"]["version"] = json!("2.18.0");
    std::fs::write(&file, legacy.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    let page = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    let row = &page["result"]["agents"][0];
    assert_eq!(row["installedVersion"], "0.180.0", "{row}");
    assert_eq!(row["args"], json!(["app-server"]));
    let page = peer
        .agents(&db, "agent.inspect", json!({"engine":"codex"}))
        .await;
    assert_eq!(page["result"]["authStatus"]["kind"], "account", "{page}");
    assert_eq!(recorded_path(), "missing");
    peer.finish(true).await;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), legacy.to_string());
    // 旧版没有可直接复用的 CLI 时，首次打开目录也不能显示适配器版本。
    let binary = Path::new(row["command"].as_str().unwrap());
    assert!(binary.starts_with(&dir));
    std::fs::remove_file(binary).unwrap();
    let mut peer = Peer::new(root.path());
    let page = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    let row = &page["result"]["agents"][0];
    assert_eq!(row["args"], legacy["args"], "{row}");
    assert!(row.get("installedVersion").is_none(), "{row}");
    peer.finish(true).await;
    assert_eq!(
        std::fs::read_to_string(root.path().join("calls"))
            .unwrap()
            .lines()
            .count(),
        2
    );
}

fn node_executable() -> String {
    let node = std::process::Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    String::from_utf8(node.stdout).unwrap().trim().to_owned()
}

fn register_peer(dir: &Path, engine: &str, mode: &str, enabled: bool) -> Value {
    if engine == "codex" {
        let native = codex::register(dir, mode);
        let registration = json!({"engine":"codex","name":"local","command":native["command"],"args":[native["args"][0],mode,dir.join("methods"),"app-server"],"enabled":enabled});
        std::fs::write(dir.join("codex.json"), registration.to_string()).unwrap();
        return registration;
    }
    std::fs::create_dir_all(dir).unwrap();
    let fixture = dir.join("v1 peer.mjs");
    std::fs::write(&fixture,r#"
import {createInterface} from "node:readline";
import {appendFileSync,readFileSync,closeSync} from "node:fs";
import {createServer} from "node:http";
import {createConnection} from "node:net";
// 测试失败时宿主会被强制终止。此时等待断言信号的轮询定时器也要退出，不能留在开发机上。
const lifetime=process.env.CODEXLY_ACP_LIFETIME_SOCKET;
if(lifetime)createConnection(lifetime).once("error",()=>process.exit(1)).once("close",()=>process.exit(0)).unref();
const [mode=process.env.TEST_MODE,log=process.env.TEST_LOG]=process.argv.slice(2);
let model="a",effort="low",flag=false;
function configOptions(){
 const levels=model==="a"?["low"]:["low","high"];
 return [
   {id:"effort",category:"thought_level",type:"select",name:"Effort",currentValue:effort,options:levels.map(value=>({value,name:value==="low"?"Low":"High"}))},
   {id:"pick",category:"model",type:"select",name:"Model",currentValue:model,options:[{group:"g",name:"Group",options:[{value:"a",name:"A"},{value:"b",name:"B"}]}]},
   {id:"flag",type:"boolean",name:"Flag",currentValue:flag}
 ];
}
let sequence=0;
let heldResume,firstClear=true;
const goalMeta=goal=>({jetbrains:{air:{goal}}});
function goalUpdate(status,sessionId="hidden-session"){
 const goal=status===null?null:{objective:"核对变更",status,createdAt:0,updatedAt:1234,tokenBudget:null,tokensUsed:12,timeUsedSeconds:2,private:"private"};
 send({method:"session/update",params:{sessionId,update:{sessionUpdate:"session_info_update",_meta:goalMeta(goal)}}});
}
let current=null,permissionDone=null,stopped=false,childDone=null;
const send=msg=>console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
function children(root){
 const emit=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
 const msg=(session,text)=>emit(session,{sessionUpdate:"agent_message_chunk",messageId:"final",content:{type:"text",text}});
 const child="子:1";
 msg(child,"private");
 emit("foreign",{sessionUpdate:"subagent_update",sessionId:"rogue"});
 msg("rogue","private");
 emit(root,{sessionUpdate:"subagent_update",sessionId:child,title:"  检查  ",state:{state:"running"}});
 emit(child,{sessionUpdate:"subagent_spawned",subagentSessionId:"nested",name:"分析",task:"查看变动"});
 emit("nested",{sessionUpdate:"subagent_update",sessionId:child,title:"private"});
 emit(child,{sessionUpdate:"subagent_update",sessionId:root,title:"private"});
 msg(child,"子回复");
 msg("nested","嵌套回复");
 emit(child,{sessionUpdate:"tool_call",toolCallId:"edit",title:"子工具",status:"completed",rawOutput:"成功"});
 emit("nested",{sessionUpdate:"plan_update",plan:{planId:"removed",entries:[{status:"completed",content:"已处理"}]}});
 emit("nested",{sessionUpdate:"plan_removed",planId:"removed"});
 emit("nested",{sessionUpdate:"plan_update",plan:{type:"markdown",planId:"a",content:"嵌套计划"}});
 emit("nested",{sessionUpdate:"session_message",messageId:"m",content:[{type:"text",text:"委派"}]});
 emit(child,{sessionUpdate:"subagent_state_update",subagentSessionId:"nested",state:"completed"});
 emit(child,{sessionUpdate:"subagent_state_update",subagentSessionId:"nested",state:"invalid"});
 emit(root,{sessionUpdate:"subagent_update",sessionId:child,state:{state:"idle"}});
}
function notices(notify){
 notify({sessionUpdate:"notice",severity:"warning",title:"  提醒  ",description:"切换上下文",_meta:{secret:"private"}});
 const text=text=>({type:"text",text});
 notify({sessionUpdate:"compaction_summary_chunk",compactionId:"c",content:text("片段")});
 notify({sessionUpdate:"session_message_chunk",messageId:"m",content:text("旧消息")});
 notify({sessionUpdate:"compaction_update",compactionId:"c",status:"completed",summary:[text("完整"),text("摘要")]});
 notify({sessionUpdate:"session_message",messageId:"m",content:[text("进度"),text("已同步")]});
}
const commands=createInterface({input:process.stdin});
commands.on("line",line=>{
 const {method,id,params,result,error}=JSON.parse(line);
 if(mode==="resume-agy-approval"){
   if(method==="session/prompt"){
     globalThis.turn=id;
     send({id:730,method:"session/request_permission",params:{sessionId:params.sessionId,toolCall:{toolCallId:"edit"},options:[{optionId:"always",kind:"allow_always",name:"永久"},{optionId:"once",kind:"allow_once",name:"本次"}]}});
     return;
   }
   if(!method && id===730){
     if(result?.outcome?.optionId!=="once")process.exit(91);
     send({id:731,method:"session/request_permission",params:{sessionId:"hidden-session",toolCall:{toolCallId:"other"},options:[{optionId:"always",kind:"allow_always",name:"永久"}]}});
     return;
   }
   if(!method && id===731){
     if(result?.outcome?.outcome!=="cancelled")process.exit(92);
     send({id:globalThis.turn,result:{stopReason:"end_turn"}});
     return;
   }
 }
 if(mode.startsWith("resume-multi") && method!=="initialize"){
   const notify=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
   const text=(id,value)=>notify(id,{sessionUpdate:"agent_message_chunk",content:{type:"text",text:value}});
   if(mode==="resume-multi-child"){
     if(!method && id===710){
       if(result?.outcome?.optionId!=="once")process.exit(95);
       notify("a",{sessionUpdate:"subagent_update",sessionId:"child",state:{state:"idle"}});
       text("a","后台汇总");
       send({id:712,method:"session/request_permission",params:{sessionId:"a",toolCall:{toolCallId:"summary"},options:[{optionId:"no",kind:"reject_once",name:"拒绝"}]}});
       return;
     }
     if(!method && id===712){
       if(result?.outcome?.optionId!=="no")process.exit(96);
       text("a","已拒绝");
       return;
     }
     if(method==="session/prompt"){
       if(params.sessionId==="a"){
         notify("a",{sessionUpdate:"subagent_update",sessionId:"child",state:{state:"requires_action"}});
         send({id:710,method:"session/request_permission",params:{sessionId:"child",toolCall:{toolCallId:"edit"},options:[{optionId:"once",kind:"allow_once",name:"允许"}]}});
         // 普通 idle 不撤销仍然有效的独立请求，只有明确取消才应代答。
         notify("a",{sessionUpdate:"subagent_update",sessionId:"child",state:{state:"idle",stopReason:"end_turn"}});
         globalThis.waiting=id;
       }else send({id,result:{stopReason:"end_turn"}});
       return;
     }
     if(method==="session/cancel"){
       send({id:globalThis.waiting,result:{stopReason:"cancelled"}});
       return;
     }
   }
   if(!method && id===711 && result?.outcome?.optionId==="once"){
     text("b","乙完成");
     send({id:globalThis.prompts.b,result:{stopReason:"end_turn"}});
     return;
   }
   appendFileSync(log,method+" "+params.sessionId+"\n");
   if(method==="$/cancel_request")return;
   if(method==="session/resume"){
     if(mode==="resume-multi-early"){
       notify("a",{sessionUpdate:"subagent_update",sessionId:"kid",state:{state:"running"}});
       text("kid","恢复后的实时消息");
     }
     send({id,result:{configOptions:configOptions()}});
   }
   else if(method==="session/close"){
     // 故意推迟关闭确认，让取消回执与下次恢复请求交错。
     if(mode==="resume-multi-stall" && params.sessionId==="a")setTimeout(()=>send({id,result:{}}),400);
     else send({id,result:{}});
   }
   else if(method==="session/prompt"){
     const jobs=globalThis.prompts??={};
     jobs[params.sessionId]=id;
     if(jobs.a && jobs.b){
       // b 不能把另一个根会话 a 注册为自己的子会话。
       notify("b",{sessionUpdate:"subagent_spawned",subagentSessionId:"a",name:"错误归属"});
       text("a","甲回复");text("b","乙回复");
       const approval={sessionId:"b",toolCall:{toolCallId:"confirm",title:"乙确认"},options:[{optionId:"once",kind:"allow_once",name:"允许"}]};
       if(mode==="resume-multi-crash"){
         // 单个请求在合法范围内，整批过期通知加上事件元数据会超过 16 MiB。
         approval.toolCall.rawInput="x".repeat(256*1024-256);
         for(let i=0;i<64;i++){
           approval.toolCall.toolCallId="confirm-"+i;
           send({id:711+i,method:"session/request_permission",params:approval});
         }
       }else send({id:711,method:"session/request_permission",params:approval});
     }
   }else if(method==="session/cancel" && params.sessionId==="a"){
     if(mode!=="resume-multi-stall")send({id:globalThis.prompts.a,result:{stopReason:"cancelled"}});
   }else process.exit(97);
   return;
 }
 const link={sessionId:"hidden-session",mode:"url",message:"确认链接",url:"https://example.invalid/confirm",elicitationId:"private-url-key"};
 if(!method && id===509){
   if(result?.outcome?.optionId!=="once")process.exit(63);
   const emit=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
   emit("子:1",{sessionUpdate:"usage_update",used:555,size:600});
   emit("子:1",{sessionUpdate:"tool_call_update",toolCallId:"late",status:"completed",rawOutput:"完成"});
   emit("子:1",{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"后台回复"}});
   emit("hidden-session",{sessionUpdate:"subagent_update",sessionId:"子:1",state:{state:"idle"}});
   const retry=setInterval(()=>{
      try{readFileSync(log+".retry-background");}catch{return;}
      clearInterval(retry);
      emit("hidden-session",{sessionUpdate:"subagent_update",sessionId:"子:1",state:{state:"idle"}});
   },10);
   return;
 }
 if(!method && id>=506 && id<=508){
   if(id===506 && result?.outcome?.outcome!=="cancelled")process.exit(60);
   if(id===507 && result?.action!=="cancel")process.exit(61);
   if(id===508 && result?.outcome?.optionId!=="child-once")process.exit(62);
   childDone();
   return;
 }
 if(!method && id===503){
   if(result?.action!=="accept" || result.content?.code!=="secret-42")process.exit(49);
   send({id:504,method:"elicitation/create",params:link});
   return;
 }
 if(!method && id===504){
   if(result?.action!=="accept" || "content" in result)process.exit(50);
   send({id:505,method:"elicitation/create",params:link});
   return;
 }
 if(!method && id===505){
   if(error?.code!==-32602)process.exit(51);
   permissionDone();
   const timer=setInterval(()=>{
     try{readFileSync(log+".complete");}catch{return;}
     clearInterval(timer);
     const later=setInterval(()=>{
       try{readFileSync(log+".background");}catch{return;}
       clearInterval(later);
     send({method:"session/update",params:{sessionId:"hidden-session",update:{sessionUpdate:"subagent_update",sessionId:"子:1",state:{state:"running"}}}});
     send({id:509,method:"session/request_permission",params:{sessionId:"子:1",toolCall:{toolCallId:"late",title:"后台调用"},options:[{optionId:"once",kind:"allow_once",name:"一次"}]}});
     },10);
     for(const elicitationId of ["unknown",link.elicitationId,link.elicitationId])
       send({method:"elicitation/complete",params:{elicitationId}});
   },10);
   return;
 }
 if(!method && id===501 && permissionDone){
   if(mode==="resume-first" && result?.outcome?.optionId==="once-原始"){
     send({id:503,method:"elicitation/create",params:{sessionId:"hidden-session",mode:"form",message:"确认",toolCallId:"cmd",_meta:{codex:{delivery:"async"}},requestedSchema:{type:"object",required:["code"],properties:{code:{type:"string",pattern:"^secret-[0-9]+$"}}}}});
     return;
   }
   if(mode==="resume-first" ? result?.outcome?.optionId!=="once-原始" : (!stopped || result?.outcome?.outcome!=="cancelled"))process.exit(43);
   if(mode==="resume-cancelled"){
     send({id:502,method:"session/request_permission",params:{sessionId:"hidden-session",toolCall:{toolCallId:"late"},options:[{optionId:"once",kind:"allow_once",name:"一次"}]}});
   }else permissionDone();
   return;
 }
 if(!method && id===502){
   if(result?.outcome?.outcome!=="cancelled")process.exit(45);
   permissionDone();
   return;
 }
 if(mode==="settings-generation" && !method && id===811){
   if(result?.outcome?.outcome!=="cancelled")process.exit(84);
   const chunk=(sessionId,text,sessionUpdate="agent_message_chunk")=>send({method:"session/update",params:{sessionId,update:{sessionUpdate,messageId:"answer",content:{type:"text",text}}}});
   chunk("other","private");
   chunk("hidden-session","private","agent_thought_chunk");
   chunk("hidden-session",globalThis.answer.slice(0,4));
   chunk("hidden-session",globalThis.answer.slice(4));
   send({id:current,result:{stopReason:globalThis.reason}});
   return;
 }
 if(method==="session/cancel"){
   if(mode==="settings-generation" || mode==="resume-agy-steer"){appendFileSync(log,"session/cancel\n");send({id:current,result:{stopReason:"cancelled"}});return;}
   if(params.sessionId!=="hidden-session" || stopped || !["resume-cancelled","resume-stall"].includes(mode))process.exit(44);
   stopped=true;
   appendFileSync(log,"session/cancel\n");
   return;
 }
 if(mode==="parallel" && !method){
   if(id===102 && result?.action==="decline" && !("content" in result))appendFileSync(log,"declined\n");
   else if(id===101 && result?.action==="cancel" && !("content" in result))send({id:current,error:{code:-32800,message:"cancelled"}});
   else process.exit(21);
   return;
 }
 if(mode==="withdraw" && !method){
   if(id!==98 || error?.code!==-32800)process.exit(20);
   send({id:current,result:{}});
   return;
 }
 if(mode==="interactive" && !method){
   if(id===91 && result?.action==="cancel"){
     send({id:92,method:"elicitation/create",params:{requestId:current,mode:"url",url:"https://user:pass@example.org",elicitationId:"bad",message:"bad"}});
   }else if(id===92 && error?.code===-32602){
     const params={requestId:current,mode:"url",url:"https://login.example.org/",elicitationId:"login",message:"Open",_meta:{secret:"private"}};
     send({id:93,method:"elicitation/create",params});
     send({id:94,method:"elicitation/create",params});
   }else if(id===94 && error?.code===-32602){
     appendFileSync(log,"rejected duplicate\n");
   }else if(id===93 && result?.action==="accept" && !("content" in result)){
     send({method:"elicitation/complete",params:{elicitationId:"login"}});
     send({id:95,method:"elicitation/create",params:{requestId:current,mode:"form",message:"Enter code",
       requestedSchema:{type:"object",title:"Verify",required:["pin"],properties:{
         pin:{type:"string",minLength:4,maxLength:4,pattern:"^[0-9]+$",_meta:{secret:"private"}}
       }}}});
   }else if(id===95 && result?.action==="accept" && result.content?.pin==="1234"){
     send({id:current,result:{}});
   }else process.exit(19);
   return;
 }
 appendFileSync(log,method+"\n");
 if(mode.startsWith("resume-pool")){
   if(method==="initialize"){
     appendFileSync(log+".launch",process.cwd()+"\n");
     // 延迟握手，让并发恢复在连接可用前到达。
     const sessionCapabilities={resume:{},options:{},additionalDirectories:{}};
     if(mode!=="resume-pool-no-close")sessionCapabilities.close={};
     const agy=mode.startsWith("resume-pool-agy");
     const name=agy?"Antigravity ACP Server":mode==="resume-pool-codefree"?"CodeFree O":"fixture";
     const old=mode.endsWith("-old");
     const version=agy?(old?"1.6.3":"1.6.4"):(old?"2.17.0":"2.18.0");
     const _meta=mode==="resume-pool-codefree"?{"codexly.dev/codefree":1,"codexly.dev/signedIn":true}:undefined;
     const ready=()=>send({id,result:{protocolVersion:1,_meta,agentInfo:{name,version},
       agentCapabilities:{sessionCapabilities,auth:{status:{},logout:{}}}}});
     setTimeout(ready,100);
     return;
   }
   if(method==="session/new" || method==="session/resume"){
     const sessionId=params.sessionId??("new-"+process.pid+"-"+(++sequence));
     const name=params.cwd.endsWith("workspace")?"cache":readFileSync(params.cwd+"/marker","utf8");
     send({method:"session/update",params:{sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[{name,description:"test"}]}}});
     send({id,result:{...(method==="session/new"?{sessionId}:{}),configOptions:configOptions()}});
     return;
   }
   if(method==="session/options"){send({id,result:{configOptions:configOptions()}});return;}
   if(method==="session/close"){send({id,result:{}});return;}
 }
 if(mode.startsWith("resume-deny-") && method==="session/resume"){
   const reason=mode==="resume-deny-policy"?"model_provider_policy_conflict":"model_provider_not_configured";
   const sessionId=mode==="resume-deny-other"?"other":params.sessionId;
   send({id,error:{code:-32600,message:"This chat uses model provider “previous”, which is no longer configured. Check your config.toml.",data:{reason,sessionId,modelProvider:"previous"}}});return;
 }
 if(mode.startsWith("resume-missing") && ["session/load","session/resume"].includes(method) && params.sessionId==="lost"){
   const details="no rollout found for thread id lost";
   send({id,error:{code:-32603,message:"Internal error",data:{details}}});return;
 }
 if((mode==="resume-missing" || mode==="resume-evicted") && method==="session/prompt"){
   if(params.sessionId!=="hidden-session" || (mode==="resume-missing" && model!=="b") || params.prompt[0].text!=="第一条")process.exit(86);
   send({id,result:{stopReason:"end_turn"}});return;
 }
 if(["resume-roots","resume-links","load-text"].includes(mode) && ["session/new","session/resume","session/load"].includes(method))
   appendFileSync(log+".roots",JSON.stringify([method,params.additionalDirectories??null])+"\n");
 if(process.env.CODEXLY_LAN_PASSWORD)process.exit(1);
 if(method==="initialize"){
   const c=params.clientCapabilities;
   if(mode==="load-complex" && (!c.subagents || !c.plan || !c.session.notices || !c.session.compaction))process.exit(19);
   if(mode==="interactive" && (!c.elicitation?.form || !c.elicitation?.url))process.exit(18);
   if(params.protocolVersion!==1 || params.clientInfo.name!=="codexly" || !c.session.configOptions.boolean || c.terminal || c.fs?.readTextFile) process.exit(2);
   if(mode.startsWith("codefree")){
     send({id,result:{protocolVersion:1,_meta:{"codexly.dev/codefree":1,"codexly.dev/signedIn":mode==="codefree-in"},agentCapabilities:{auth:{logout:{}}}}});
     return;
   }
   if(mode==="hang"){appendFileSync(log+".pid",String(process.pid));setInterval(()=>{},1000);return;}
   if(mode==="agy"||mode==="signed-out"){
     send({id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
     return;
   }
   const agentCapabilities=mode==="legacy"?{_meta:{authStatus:{}}}:mode==="minimal"?{}:{auth:{status:{},logout:{}},providers:{}};
   if(mode==="quota"||mode==="quota-fallback"||mode==="quota-wait")agentCapabilities.quota={};
   if(mode.startsWith("quota-"))agentCapabilities._meta={"codexly/account-quota":1};
   if(mode.startsWith("settings"))agentCapabilities.sessionCapabilities={close:{}};
   if(mode.startsWith("settings-options"))agentCapabilities.sessionCapabilities.options={};
   if(mode==="settings-history")agentCapabilities.sessionCapabilities.list={};
   if(mode.startsWith("resume-rewind"))agentCapabilities.loadSession=true;
   if(mode==="resume-first" || mode==="resume-queue")agentCapabilities.promptCapabilities={image:true};
   if(mode==="replay" || mode==="resume-first" || mode==="resume-missing" || mode==="resume-evicted")agentCapabilities.loadSession=true;
   if(mode.startsWith("load-")){agentCapabilities.loadSession=true;agentCapabilities.sessionCapabilities={close:{}};}
   if(mode.startsWith("resume"))agentCapabilities.sessionCapabilities={resume:{},close:{}};
   if(mode==="resume-rewind-load")delete agentCapabilities.sessionCapabilities.resume;
   if(mode.startsWith("resume-warm"))delete agentCapabilities.sessionCapabilities.close;
   if(mode==="resume-warm-crash" || mode==="resume-multi-crash" || mode==="resume-multi-early" || mode.endsWith("-eof")){
     const crash=setInterval(()=>{
       try{readFileSync(log+".crash");}catch{return;}
       if(mode.endsWith("-eof")){
         clearInterval(crash);
         // stdout 已断开但进程还在做退出清理，恢复会话不能抢在旧进程之前。
         if(mode==="resume-multi-eof"){
           commands.close();
           setTimeout(()=>{
             appendFileSync(log,"eof-exit\n");
             process.exit(0);
           },300);
         }
         closeSync(1);
         return;
       }
       process.exit(42);
     },25).unref();
   }
   if(mode.startsWith("resume-cursor") && !c.session.cursors && !(mode==="resume-cursor-after" && c.plan))process.exit(63);
   if(mode.startsWith("resume-rewind") && c.session.cursors && !c.session.rewind)process.exit(76);
   if(mode==="resume-management")agentCapabilities.sessionCapabilities={title:{},delete:{}};
   if(mode==="resume-fork" || mode.startsWith("resume-cursor")){agentCapabilities.sessionCapabilities.fork={};agentCapabilities.loadSession=true;}
   if(mode==="resume-fork" || mode==="resume-cursor-before")agentCapabilities.sessionCapabilities.options={};
   if(mode==="resume-roots" || mode==="load-text")agentCapabilities.sessionCapabilities.additionalDirectories={};
   send({id,result:{protocolVersion:mode==="v2"?2:1,agentInfo:{name:"fixture",version:"1",_meta:{secret:"private"}},agentCapabilities,
    ...(mode.startsWith("resume-agy-")?{agentInfo:{name:"Antigravity ACP Server",version:mode==="resume-agy-steer"?"1.6.4":"1"}}:{}),
    ...(mode.startsWith("resume-steer")?{agentInfo:{name:"@agentclientprotocol/codex-acp",version:mode==="resume-steer-old"?"2.7.9":"2.8.0"},_meta:{steering:{supported:true}}}:{}),
    ...(mode==="resume-steer-codefree"?{agentInfo:{name:"CodeFree O",version:"0.1.6"},_meta:{"codexly.dev/codefree":1,"codexly.dev/signedIn":true,steering:{supported:true}}}:{}),
    ...(mode.startsWith("resume-goal")?{_meta:goalMeta({version:1,controlMethod:mode==="resume-goal"?"_session/goal":"private",actions:["clear","pause","unknown","pause","resume"]})}:{}),
    authMethods:[...(mode==="gateway-login"?[{id:"gateway-login",name:"gateway"}]:[]),{id:"api-key",name:"key"},{id:"browser",name:"login",_meta:{secret:"private"}},{type:"terminal",id:"tty",name:"terminal",args:["private"]}]}});
   if(mode==="legacy")send({method:"_auth/status_update",params:{authStatus:{kind:"gateway",label:"Custom",token:"private",account:{email:"a@b",plan:"pro",id:"private"}}}});
 }else if(method==="quota/status"){
   if(mode==="quota-wait")return;
   if(mode==="quota-fallback"){send({id,error:{code:-32601,message:"private"}});return;}
   send({method:"quota/status_update",params:{pools:[
     {poolId:"private",meters:[{meterId:"a",window:"PT5H",usedPercent:120},
        {meterId:"b",window:"P7D",remaining:3,limit:4,resetsAt:"2027-01-15T16:00:00+08:00"},
        {meterId:"c",label:"月度",used:1,limit:10,resetsAt:"2027-01-15"}]},
     {poolId:"other",label:"Spark",meters:[{meterId:"private",window:"PT5H"}]}]}});
   send({id,result:{pools:[]}});
 }else if(method==="_codexly/account/quota"){
   send({id,result:{fiveHour:null,sevenDay:80,reason:null,tier:"L1",meters:[{label:"A",remaining:null,unlimited:true}],
      workdaySchedule:{startTime:mode==="quota-invalid"?"25:00":"09:00",endTime:"18:00",timeZone:"Asia/Shanghai"}}});
 }else if(mode==="native" && method==="providers/list"){
   send({id,result:{providers:[{providerId:"openai",supported:["openai"],required:false,current},
     {providerId:"main",supported:["vendor-api","bedrock","vertex"],required:false,current}]}});
 }else if(mode==="native" && method==="providers/set"){
   const {baseUrl,apiType,headers}=params;
   if(baseUrl==="https://first.example" && headers?.Authorization!=="Bearer private")process.exit(30);
   if(baseUrl==="https://second.example" && headers?.Authorization!=="Bearer replacement")process.exit(31);
   current={apiType,baseUrl};
   send({id,result:{}});
 }else if(mode==="native" && method==="providers/disable"){
   current=null;
   send({id,result:{}});
 }else if(method==="providers/list"){
   send({id,result:{providers:[
     {providerId:"gateway",supported:["openai"],required:false,current,_meta:{token:"private"}},
     {providerId:"main",supported:["vendor-api"],required:true,current:null}
   ]}});
 }else if(method==="providers/set"){
   const {providerId,apiType,baseUrl,headers}=params;
   if(providerId!=="gateway" || apiType!=="openai")process.exit(9);
   if(baseUrl==="https://first.example" && headers?.Authorization!=="private")process.exit(10);
   if(baseUrl==="https://second.example" && headers?.Authorization)process.exit(11);
   if(baseUrl==="https://broken.example")send({id,error:{code:-32603,message:"private"}});
   else {
     current={apiType,baseUrl,_meta:{token:"private"},headers};
     send({id,result:{}});
   }
 }else if(method==="providers/disable"){
   if(params.providerId!=="gateway")process.exit(12);
   current=null;
   send({id,result:{}});
 }else if(method==="session/set_mode" && mode==="modes"){
   if(params.sessionId!=="hidden-session"||!["ask","plan"].includes(params.modeId))process.exit(10);
   send({id,result:{}});
 }else if(method==="session/set_config_option"){
   if(params.sessionId!=="hidden-session")process.exit(8);
   if(mode==="resume-hold")return;
   if(mode==="resume-config-error"){send({id,error:{code:-32603,message:"private"}});return;}
   // agy 切换模型后异步公告默认档位，公告可能夹在下一次档位请求和响应之间。
   if((mode==="resume-interleaved" || mode==="resume-first") && params.configId==="effort")
     send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"config_option_update",configOptions:configOptions()}}});
   if(params.configId==="pick"){model=params.value;effort="low";}
   else if(params.configId==="effort"&&model==="b")effort=params.value;
   else if(params.configId==="flag"&&params.type==="boolean")flag=params.value;
   else process.exit(9);
   send({id,result:{configOptions:configOptions()}});
 }else if(method==="session/list"&&mode==="settings-history"){
   if(params.cwd!==undefined)process.exit(27);
   const page=JSON.parse(readFileSync(log+".pages","utf8"))[params.cursor??"first"];
   if(!page)process.exit(28);
   send({id,result:page});
 }else if(method==="session/set_title"||method==="session/delete"){
   if(mode!=="resume-management"||params.sessionId!=="hidden-session")process.exit(65);
   send({id,result:method==="session/delete"?{}:{title:params.title==="空"?" ":params.title+"!"}});
 }else if(method==="session/fork"){
   if(mode.startsWith("resume-cursor")){
     if(params.sessionId!=="hidden-session" || params.cursorId!==(mode==="resume-cursor-after"?"reply-point":"user-point"))process.exit(64);
   }else if(mode!=="resume-fork" || params.sessionId!=="hidden-session" || params.cwd!==process.cwd() || params.cursorId)process.exit(61);
   const options=configOptions();
   if(params.configOptions?.length)process.exit(64);
   send({id,result:{sessionId:"forked",configOptions:options}});
 }else if(method==="session/load"){
   if(mode==="resume-rewind-load"){
     const notify=update=>send({method:"session/update",params:{sessionId:params.sessionId,update}});
     notify({sessionUpdate:"session_rewound",cursorId:"historical"});
     notify({sessionUpdate:"cursor_update",cursorId:"before",anchor:{type:"user_message",position:"before",messageId:"2"},capabilities:{rewind:{}}});
     send({id,result:{configOptions:configOptions()}});return;
   }

   if(mode==="resume-fork" && params.sessionId==="forked"){
     for(const [sessionUpdate,messageId,text] of [["user_message_chunk","u","提问"],["agent_message_chunk","r","校准后的回复"]])
       send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate,messageId,content:{type:"text",text}}}});
     send({id,result:{}});
     return;
   }
   if(params.sessionId!=="hidden-session" || params.cwd!==process.cwd())process.exit(30);
   const chunk=(sessionUpdate,messageId,text,sessionId=params.sessionId)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate,messageId,content:{type:"text",text}}}});
   chunk("user_message_chunk","private","private","other-session");
   if(mode==="resume-rewind-auto" || mode==="resume-rewind-missing"){
     chunk("user_message_chunk","1","第一");
     chunk("agent_message_chunk","1","回复1");
     send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"cursor_update",cursorId:"ignore"}}});
     send({id,result:{}});return;
   }
   if(mode.startsWith("resume-cursor")){
     const cursor=(cursorId,anchor,capabilities,sessionId=params.sessionId)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"cursor_update",cursorId,anchor,capabilities}}});
     const after={type:"agent_message",messageId:"first",position:"after"};
     chunk("user_message_chunk","u1","提问");
     chunk("agent_message_chunk","first","首条");
     cursor("foreign",after,{fork:{}},"other");
     cursor("reply-point",after,{fork:{}});
     if(mode!=="resume-cursor-after")cursor("reply-point",undefined,{});
     if(mode==="resume-cursor-gap")chunk("agent_message_chunk","extra","中间回复");
     chunk("user_message_chunk","u2","跟进");
     cursor("user-point",{type:"user_message",messageId:"u2",position:"before"},{fork:{}});
     send({id,result:{}});
     return;
   }
   if(mode==="load-continuation"){
     chunk("user_message_chunk",undefined,"继续补测试接续记录.md\n历史正文");
     chunk("agent_message_chunk",undefined,"补回回答");
     send({id,result:{}});
     return;
   }
   if(mode.startsWith("load-steer")){
     const guide=mode==="load-steer-known"?"independent":"guide";
     chunk("user_message_chunk","original","原始问题");
     chunk("agent_message_chunk","first","准备中");
     chunk("user_message_chunk",guide,"改用");
     send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"usage_update"}}});
     chunk("user_message_chunk",guide,mode==="load-steer-wrong"?"不同方案":"这个方案");
     if(mode==="load-steer-link"){
       send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"user_message_chunk",messageId:"guide",content:{type:"resource_link",name:"方案.txt",uri:"file:///not-read"}}}});
     }else chunk("user_message_chunk",guide,"[@方案.txt](file:///not-read)");
     chunk("user_message_chunk","second","接着做");
     chunk("agent_message_chunk","final","补齐的回答");
     chunk("user_message_chunk","independent","接着做");
     send({id,result:{}});
     return;
   }
   if(mode==="load-media"){
     const media=(sessionUpdate,messageId,content)=>send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate,messageId,content}}});
     const image={type:"image",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",mimeType:"image/jpeg",uri:"file:///private/图.png?secret=1"};
     chunk("user_message_chunk","q","前🙂");
     media("user_message_chunk","q",image);
     chunk("user_message_chunk","q","后");
     chunk("agent_message_chunk","a","答");
     media("agent_message_chunk","a",image);
     media("agent_message_chunk","a",image);
     chunk("agent_message_chunk","a","复");
     chunk("user_message_chunk",undefined,"文件");
     media("agent_message_chunk",undefined,{type:"resource",resource:{uri:"file:///private/data.exe#part",blob:"YWJj"}});
     media("agent_message_chunk",undefined,{type:"image",data:"broken!",mimeType:"image/png"});
     const inline="[@image](data:image/png;base64,"+image.data+")";
     chunk("user_message_chunk","inline","前🙂"+inline+"后");
     chunk("agent_message_chunk","example","[@image](data:image/gif;base64,R0lGODlh)");
     chunk("user_message_chunk","mixed","左[@image](data:image/png;base64,"+inline+"中[@image](data:image/jpeg;base64,R0lGODlh)"+inline+"右");
     send({id,result:{}});
     return;
   }
   if(mode.startsWith("load-large")){
     const tool=update=>send({method:"session/update",params:{sessionId:params.sessionId,update:{toolCallId:"t",...update}}});
     chunk("user_message_chunk","q","问题");
     tool({sessionUpdate:"tool_call",title:"测试",rawInput:{text:"中".repeat(6000)},content:[{type:"content",content:{type:"text",text:"旧".repeat(100000)}}]});
     tool({sessionUpdate:"tool_call_update",status:"completed",rawOutput:"a".repeat(262143)+"🙂尾"});
     if(mode==="load-large-more"){
       chunk("user_message_chunk","second","新增[@image](data:image/gif;base64,R0lGODlh)");
     }
     if(mode==="load-large-error"){
       chunk("user_message_chunk","second","中断");
       send({id,error:{code:-32603,message:"private"}});
     }else send({id,result:{}});
     return;
   }
   if(mode.startsWith("load-order")){
     chunk("user_message_chunk","b","乙");
     chunk("user_message_chunk","a","甲");
     if(mode==="load-order-repeat")chunk("user_message_chunk","extra","乙");
     send({id,result:{}});
     return;
   }
   if(mode==="load-complex"){
     const tool=update=>send({method:"session/update",params:{sessionId:params.sessionId,update}});
     chunk("user_message_chunk","q","检查");
     chunk("agent_thought_chunk",undefined,"公开");
     chunk("agent_thought_chunk",undefined,"摘要");
     chunk("agent_message_chunk",undefined,"开始");
     tool({sessionUpdate:"tool_call",toolCallId:"edit",title:"编辑",status:"in_progress",rawInput:{path:"a.txt",line:2}});
     tool({sessionUpdate:"tool_call_update",toolCallId:"edit",content:[{type:"diff",path:"a.txt",oldText:"a\nb\nc\n",newText:"a\nB\nc\n"}]});
     chunk("agent_message_chunk",undefined,"结");
     tool({sessionUpdate:"tool_call_update",toolCallId:"edit",_meta:{"codexly.dev/commandOutputDelta":"临时日志"}});
     tool({sessionUpdate:"tool_call_update",toolCallId:"edit",status:"completed",rawOutput:"完成"});
     chunk("agent_message_chunk",undefined,"束");
     tool({sessionUpdate:"tool_call",toolCallId:"read",title:"未完成"});
     chunk("agent_message_chunk","final","尾");
     chunk("agent_message_chunk","final","声");
     notices(tool);
     children(params.sessionId);
     send({id,result:{}});
     return;
   }
   for(let i=0;i<(mode==="load-short"?20:22);i++){
     chunk("user_message_chunk","user-"+i,'<codexly-global-instructions length="3">\n🙂a\n</codexly-global-instructions>\n\n');
     chunk("user_message_chunk","user-"+i,"重复问题");
     chunk("agent_message_chunk",undefined,"回复");
     if(mode==="load-text" && i===0)send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"plan",entries:[]}}});
     chunk("agent_message_chunk",undefined,"🙂");
   }
   if(mode==="load-tool")send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"tool_call"}}});
   send(mode==="load-error"?{id,error:{code:-32603,message:"private"}}:{id,result:{}});
 }else if(method==="session/rewind"){
   const {sessionId,cursorId}=params;
   if(sessionId!=="hidden-session" || cursorId!==(mode.startsWith("resume-rewind-after")?"after":"before"))process.exit(76);
   const update=update=>send({method:"session/update",params:{sessionId,update}});
   if(mode.endsWith("-unsupported")){send({id,error:{code:-32601,message:"unsupported"}});return;}
   if(mode.endsWith("-reject")){send({id,error:{code:-32602,message:"invalid"}});return;}
   send({method:"session/update",params:{sessionId:"foreign",update:{sessionUpdate:"session_rewound",cursorId}}});
   // 同名元数据不能替代原生回退确认。
   if(mode.endsWith("-missing"))update({sessionUpdate:"cursor_update",cursorId,_meta:{"codexly.dev/rewind":"confirmed"}});
   else update({sessionUpdate:"session_rewound",cursorId:mode.endsWith("-wrong")?"wrong":cursorId});
   send({id,result:mode.endsWith("-malformed")?false:{}});
 }else if(method==="_session/steering"){
   if(!globalThis.running || params.sessionId!=="hidden-session" || params._meta?.steering?.idleBehavior!=="promptRequired")process.exit(71);
   const text=params.prompt[0].text;
   if(text==="拒绝")send({id,result:{outcome:"promptRequired",reason:"noRunningTurn"}});
   else if(text==="未知")send({id,result:{}});
   else{
     if(text==="结束")send({id:globalThis.running,result:{stopReason:"end_turn"}});
     send({id,result:{outcome:"injected"}});
   }
 }else if(method==="session/prompt"){
   if(mode==="resume-agy-steer"){
     if(params.sessionId!=="hidden-session" || params._meta)process.exit(71);
     const text=params.prompt[0].text;
     if(text==="拒绝"){send({id,error:{code:-32602,message:"invalid params"}});return;}
     // agy 接受引导时先结束上一条请求，最新请求一直挂到下次引导或回合结束。
     if(current!==null)send({id:current,result:{stopReason:"end_turn"}});
     current=id;
     if(text==="队列")send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"继续执行"}}}});
     return;
   }
   if(mode==="resume-save" || mode==="resume-refresh"){
     const text=params.prompt[0].text;
     send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
     if(mode==="resume-save" && text==="限流"){
       send({id,error:{code:-32603,message:"429 Too Many Requests"}});return;
     }
     if(text==="first"){
       const timer=setInterval(()=>{
         try{readFileSync(log+".finish");}catch{return;}
         clearInterval(timer);send({id,result:{stopReason:"end_turn"}});
       },10);
     }else send({id,result:{stopReason:"end_turn"}});
     return;
   }
   if(mode==="resume-answer"){
     const chunk=content=>send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",messageId:"answer",content}}});
     chunk({type:"text",text:"before"});
     if(params.prompt[0].text==="media"){
       send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"future_status"}}});
       chunk({type:"image",mimeType:"image/gif",data:"R0lGODlh"});
       chunk({type:"audio",mimeType:"audio/wav",data:"YWJj"});
       chunk({type:"resource",resource:{uri:"file:///sample.bin",blob:"eHl6"}});
     }else{
       for(let i=0;i<30;i++)chunk({type:"text",text:"回答😀\n".repeat(8000)});
     }
     chunk({type:"text",text:"after"});
     send({id,result:{stopReason:"end_turn"}});return;
   }
   if(mode==="settings-generation"){
     const text=params.prompt[0].text;
     if(model!=="b" || params.sessionId!=="hidden-session" || params.prompt.length!==1 || !text.includes("素材"))process.exit(83);
     current=id;
     if(text.endsWith("等待"))return;
     globalThis.reason=text.endsWith("拒绝")?"refusal":"end_turn";
     globalThis.answer=text.includes('{"title"')?JSON.stringify({title:"“ 整理   任务。 ”"}):
       text.endsWith("越界")?JSON.stringify({message:"x".repeat(131072)}):
       text.endsWith("多字段")?JSON.stringify({message:"x",extra:true}):
       JSON.stringify({message:text.includes("Conventional Commit")?"feat: 变更":" 优化结果 "});
     send({id:811,method:"session/request_permission",params:{sessionId:"hidden-session",toolCall:{toolCallId:"private",title:"工具"},options:[{optionId:"allow",kind:"allow_once",name:"允许"}]}});
     return;
   }
   if(mode.startsWith("resume-steer")){
     globalThis.running=id;
     return;
   }
   if(mode==="resume-queue"){
     const [dir,text,image,file]=params.prompt;
     if(dir.type!=="resource_link" || !dir.uri.endsWith("/") || text.text!=="note.txt\n内容" || image.data!=="iVBORw0KGgo=" || readFileSync(new URL(file.uri),"utf8")!=="%PDF-test")process.exit(75);
     send({id,result:{stopReason:"end_turn"}});return;
   }
   if(mode.startsWith("resume-rewind")){
     const notify=update=>send({method:"session/update",params:{sessionId:params.sessionId,update}});
     const messageId=String(++sequence);
     notify({sessionUpdate:"user_message_chunk",messageId,content:{type:"text",text:"private"}});
     notify({sessionUpdate:"agent_message_chunk",messageId,content:{type:"text",text:"回复"+messageId}});
     if(sequence===1 && mode.startsWith("resume-rewind-after"))notify({sessionUpdate:"cursor_update",cursorId:"after",anchor:{type:"agent_message",position:"after",messageId},capabilities:{rewind:{}}});
     if(sequence===2 && mode==="resume-rewind-after-withdraw")notify({sessionUpdate:"cursor_update",cursorId:"after",capabilities:null});
     if(sequence===2 && mode!=="resume-rewind-load" && !mode.startsWith("resume-rewind-after")){
       notify({sessionUpdate:"cursor_update",cursorId:"before",anchor:{type:"user_message",position:"before",messageId},capabilities:{rewind:{}}});
       notify({sessionUpdate:"cursor_update",cursorId:"before",...(mode.endsWith("-revoke")?{capabilities:{fork:{}}}:{})});
     }
     if(sequence===2 && mode==="resume-rewind-auto"){
       const timer=setInterval(()=>{
         try{readFileSync(log+".rewind");}catch{return;}
         clearInterval(timer);
         notify({sessionUpdate:"session_rewound",cursorId:"before"});
       },10);
     }
     send({id,result:{stopReason:"end_turn"}});return;
   }
   if(mode==="resume-fork"){
     if(params.sessionId!=="forked" || params.prompt.length!==1 || params.prompt[0].text!=="继续")process.exit(62);
     send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"分支新回复"}}}});
     send({id,result:{stopReason:"end_turn"}});
     return;
   }
   if(mode==="resume-context"){
     const [user,excerpt,file]=params.prompt;
     if(user.text!=="继续" || model!=="b" || effort!=="high" || !flag || !excerpt.text.includes("实现导出") || !excerpt.text.includes("最近回复"))process.exit(58);
     if(file){
       if(!excerpt.text.startsWith("接续摘录.md") || file.name!=="接续记录.md" || !file.description || file.type!=="resource_link")process.exit(59);
       const data=readFileSync(new URL(file.uri),"utf8");
       if(!data.includes('## 回合 22') || !data.includes("早期正文") || data.includes("未提交") || data.includes("内部输出") || Buffer.byteLength(data)!==file.size)process.exit(60);
     }else if(!excerpt.text.startsWith("接续记录.md") || excerpt.text.includes("内部输出"))process.exit(61);
     send({id,result:{stopReason:"end_turn"}});
     return;
   }
   if(mode==="resume-roots" || mode==="resume-links"){
     if(params.sessionId!=="hidden-session" || !params.prompt.every(p=>p.type==="resource_link" && p.uri.endsWith("/")))process.exit(57);
     send({id,result:{stopReason:"end_turn"}});
     return;
   }
   if(params.sessionId!=="hidden-session" || params.prompt.length!==(mode==="resume-first"?5:1) || params.prompt[0].text!=="你好" || params.prompt[0].type!=="text")process.exit(32);
   if(mode==="resume-first" && (params.prompt[2].type!=="text" || params.prompt[2].text!=="资料.txt\n附件原文🌱"))process.exit(52);
   const chunk=(sessionId,text,sessionUpdate="agent_message_chunk")=>send({method:"session/update",params:{sessionId,update:{sessionUpdate,content:{type:"text",text}}}});
   chunk("other","private");
   chunk(params.sessionId,"摘要","agent_thought_chunk");
   chunk(params.sessionId,"你好");
   const notify=update=>send({method:"session/update",params:{sessionId:params.sessionId,update}});
   notify({sessionUpdate:"usage_update",used:12,size:0,cost:{amount:1,currency:"private"},_meta:{"codexly.dev/turnOutputTokens":0}});
   notify({sessionUpdate:"plan",entries:[{content:"检查",status:"in_progress",priority:"high"}]});
   notify({sessionUpdate:"plan_update",plan:{type:"markdown",planId:"a",content:"说明"}});
   notify({sessionUpdate:"plan_update",plan:{type:"items",planId:"b",entries:[{content:"构建",status:"unknown"}]}});
   notify({sessionUpdate:"plan_update",plan:{type:"items",planId:"a",entries:[{content:"检查",status:"completed"}]}});
   notify({sessionUpdate:"plan_removed",planId:"a"});
   notify({sessionUpdate:"plan_removed",planId:"a"});
   notify({sessionUpdate:"plan_removed",planId:"b"});
   notify({sessionUpdate:"usage_update",used:9007199254740992,size:100});
   notify({sessionUpdate:"usage_update",used:20,size:100,_meta:{"codexly.dev/turnOutputTokens":-1}});
   notify({sessionUpdate:"tool_call",toolCallId:"edit",title:"编辑",status:"in_progress",rawInput:{path:"a.txt"}});
   notify({sessionUpdate:"tool_call_update",toolCallId:"edit",content:[{type:"diff",path:"a.txt",oldText:"a\n",newText:"b\n"}]});
   chunk(params.sessionId,"🙂");
   notify({sessionUpdate:"tool_call_update",toolCallId:"edit",status:"completed",rawOutput:"长".repeat(6000)});
   chunk(params.sessionId,"尾");
   notify({sessionUpdate:"tool_call",toolCallId:"read",title:"  "});
   notify({sessionUpdate:"tool_call",toolCallId:"cmd",title:"运行",kind:"execute",status:"in_progress",_meta:{"codexly.dev/commandOutput":true}});
   const writeLog=text=>notify({sessionUpdate:"tool_call_update",toolCallId:"cmd",_meta:{"codexly.dev/commandOutputDelta":text}});
   writeLog("日志🌱");
   const finishPrompt=()=>{
   writeLog("第二段");
   if(mode==="resume-stall")return;
   if(mode==="resume-first"){notices(notify); children(params.sessionId);}
   const complete=()=>{
   if(mode!=="resume-cancelled")notify({sessionUpdate:"tool_call_update",toolCallId:"cmd",status:"completed",rawOutput:"重复日志"});
   send(mode==="resume-prompt-error"?{id,error:{code:-32603,message:"Internal error",data:{details:"stream disconnected before completion: error sending request",debug:"private"}}}:{id,result:{stopReason:mode==="resume-cancelled"?"cancelled":"end_turn"}});
   };
   if(mode!=="resume-first")return complete();
   let waiting=3;
   childDone=()=>{if(--waiting===0)complete();};
   const approval=(id,sessionId)=>send({id,method:"session/request_permission",params:{sessionId,toolCall:{toolCallId:"edit"},options:[{optionId:"child-once",kind:"allow_once",name:"一次"}]}});
   approval(506,"foreign");
   send({id:507,method:"elicitation/create",params:{sessionId:"nested",mode:"form",toolCallId:"edit",message:"确认",requestedSchema:{type:"object",properties:{code:{type:"string"}}}}});
   approval(508,"子:1");
   // 普通完成不撤销无关问卷。只在下级明确报告被取消后，才期待客户端回复 cancel。
   send({method:"session/update",params:{sessionId:"子:1",update:{sessionUpdate:"subagent_update",sessionId:"nested",state:{state:"idle",stopReason:"cancelled"}}}});
   };
   const ask=()=>{
     notify({sessionUpdate:"available_commands_update",availableCommands:[{name:"review",description:"test"}]});
     notify({sessionUpdate:"plan",entries:[{content:"审批",status:"in_progress"}]});
     permissionDone=finishPrompt;
     send({id:501,method:"session/request_permission",params:{sessionId:params.sessionId,toolCall:{toolCallId:"cmd",title:"执行",rawInput:{file:"test"}},options:[{optionId:"always",kind:"allow_always",name:"始终"},{optionId:"once-原始",kind:"allow_once",name:"一次"}]}});
   };
   if(mode==="resume-first"){
     const timer=setInterval(()=>{
       try{readFileSync(log+".continue");}catch{return;}
       clearInterval(timer);
       const [,folder,,image,file]=params.prompt;
       if(folder.type!=="resource_link" || folder.name!=="目录 #1" || !folder.uri.startsWith("file:///") || !folder.uri.endsWith("/%E7%9B%AE%E5%BD%95%20%231/"))process.exit(56);
       if(image.type!=="image" || image.mimeType!=="image/png" || image.data!=="iVBORw0KGgo=")process.exit(53);
       if(file.type!=="resource_link" || file.name!=="示例.pdf" || file.mimeType!=="application/pdf")process.exit(54);
       const copy=new URL(file.uri);
       if(copy.protocol!=="file:" || readFileSync(copy,"utf8")!=="%PDF-fixture")process.exit(55);
       appendFileSync(copy,"modified");
       ask();
     },10);
   }else if(mode==="resume-cancelled"||mode==="resume-stall")ask();else finishPrompt();
 }else if(method==="_session/goal"){
   if(mode!=="resume-goal" || params.sessionId!=="hidden-session" || Object.keys(params).length!==2)process.exit(74);
   if(params.action==="clear" && firstClear){
     firstClear=false;
     goalUpdate(null,"foreign");
     goalUpdate("invalid");
     send({id,result:{}});return;
   }
   if(params.action==="resume"){
     heldResume=id;goalUpdate("active");
     const chunk=(sessionId,text)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
     chunk("foreign","private");
     chunk(params.sessionId,"自主执行");
     return;
   }
   if(params.action==="pause")goalUpdate("paused");
   else if(params.action==="clear")goalUpdate(null);
   else process.exit(75);
   send({id,result:{}});
   if(heldResume){send({id:heldResume,result:{}});heldResume=null;}
 }else if(method==="session/resume"){
   if(mode==="resume-refresh" && readFileSync(log,"utf8").split("session/resume").length===2){
     const options=configOptions();
     options[1].options[0].options.pop();
     send({id,result:{configOptions:options}});return;
   }
   if((mode!=="resume-cap" && mode!=="resume-fork" && !mode.startsWith("resume-warm") && params.sessionId!=="hidden-session") || (params.mcpServers??[]).length!==0 || params.cwd!==process.cwd())process.exit(29);
   if(mode.startsWith("resume-goal")){
     goalUpdate("limited");
     goalUpdate("bad");
     goalUpdate(null,"foreign");
   }
   if(mode==="resume-learn"){
     const wait=setInterval(()=>{
       try{readFileSync(log+".announce");}catch{return;}
       clearInterval(wait);
       const push=sessionId=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"config_option_update",configOptions:configOptions()}}});
       model="b";effort="high";push(params.sessionId);
       model="foreign";push("other-session");
     },10);
   }
   if(mode==="resume-watch"){
     const notify=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
     notify(params.sessionId,{sessionUpdate:"available_commands_update",availableCommands:[{name:"review",description:"test",input:{hint:"file",extra:"private"},extra:"private"}]});
     notify(params.sessionId,{sessionUpdate:"session_info_update",updatedAt:"2026-12-23T00:00:00Z",title:"private"});
     notify("other-session",{sessionUpdate:"available_commands_update",availableCommands:[]});
     notify("other-session",{sessionUpdate:"session_info_update",updatedAt:null});
     notify(params.sessionId,{sessionUpdate:"usage_update",used:7,size:0,cost:{amount:3,currency:"private"}});
     notify("other-session",{sessionUpdate:"usage_update",used:9,size:100});
     notify(params.sessionId,{sessionUpdate:"usage_update",used:-1,size:1});
     const wait=setInterval(()=>{
       try{readFileSync(log+".notice");}catch{return;}
       clearInterval(wait);
       const notice=(session,title)=>notify(session,{sessionUpdate:"notice",title,severity:"info",_meta:{secret:"private"}});
       notify(params.sessionId,{sessionUpdate:"usage_update",used:11,size:200});
       notice("other-session","private");
       notice(params.sessionId,"  ");
       notice(params.sessionId," 空闲提醒 ");
     },10);
   }
   if(mode==="resume-fail")send({id,error:{code:-32603,message:"private"}});
   else send({id,result:{configOptions:configOptions()}});
   if(mode==="resume-watch"){
     const push=sessionId=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"config_option_update",configOptions:configOptions()}}});
     flag=true;
     push(params.sessionId);
     flag=false;
     push("other-session");
     send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"current_mode_update",currentModeId:"ask"}}});
   }
 }else if(method==="session/options" && mode.startsWith("settings-options")){
   if(!params.cwd || params.sessionId!=null || params.mcpServers!=null)process.exit(92);
   if(mode==="settings-options-error")send({id,error:{code:-32603,message:"private"}});
   else send({id,result:{configOptions:configOptions()}});
 }else if(method==="session/new"){
   if(params.mcpServers.length!==0)process.exit(5);
   if(mode==="settings-no-models"){
     send({id,error:{code:-32603,message:"Internal error",data:{details:"Codex did not return any models"}}});
     return;
   }
   if(mode==="resume-lost")process.exit(0);
   if(mode==="resume-late"){
     const wait=setInterval(()=>{
       try{readFileSync(log+".release");}catch{return;}
       clearInterval(wait);
       send({id,result:{sessionId:"hidden-session",configOptions:configOptions()}});
     },10);
     return;
   }
   if(["resume-save","resume-missing","resume-first","resume-config-error","resume-roots","resume-links","resume-context"].includes(mode)){
     if(params.cwd!==process.cwd())process.exit(31);
     const notify=(sessionId,name)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[{name,description:"test"}]}}});
     // 无关会话的正文不能挤掉早于 new 响应到达的真实命令公告。
     for(let n=0;n<20;n++)send({method:"session/update",params:{sessionId:"other"+n,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"private"}}}});
     notify("hidden-session","review");
     notify("other","private");
     send({method:"session/update",params:{sessionId:"hidden-session",update:{sessionUpdate:"config_option_update",configOptions:configOptions()}}});
     send({id,result:{sessionId:"hidden-session",configOptions:configOptions()}});
     return;
   }
   if(mode==="settings-preview" || mode==="settings-options"){
     appendFileSync(log+".cwd",params.cwd+"\n");
     const announce=(sessionId,name)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[{name,description:"test",input:{hint:"file",extra:"private"},extra:"private"}]}}});
     announce("hidden-session","review");
     announce("other","private");
   }
   if(mode==="modes")send({id,result:{sessionId:"hidden-session",modes:{currentModeId:"ask",availableModes:[{id:"ask",name:"Ask"},{id:"plan",name:"Plan"}]}}});
   else if(mode.startsWith("settings"))send({id,result:{sessionId:"hidden-session",configOptions:configOptions()}});
   else if(["signed-out","resume-auth"].includes(mode))send({id,error:{code:-32000,message:"not signed in"}});
   else send({id,result:{sessionId:"hidden-session",_meta:{antigravity:{tier:{id:"pro",name:"Pro"}}}}});
 }else if(method==="session/close"){
   if(mode!=="resume-cap" && !(mode==="resume-fork" && params.sessionId.startsWith("extra-")) && params.sessionId!=="hidden-session" && !((mode==="resume-fork" || mode.startsWith("resume-cursor")) && params.sessionId==="forked"))process.exit(6);
   if(mode==="settings-closed"){send({id,error:{code:-32002,message:"already closed"}});return;}
   if(mode==="settings-fail"){send({id,error:{code:-32603,message:"private"}});return;}
   send({id,result:{}});
 }else if(method==="auth/status"){
   if(mode==="unknown"){
     send({method:"_auth/status_update",params:{authStatus:{kind:"account",label:"old"}}});
     send({id,result:{state:"unknown"}});
     return;
   }
   if(mode==="push")send({method:"auth/status_update",params:{state:"unauthenticated"}});
   send({id,result:{state:"authenticated",accounts:[{active:false,label:"old"},{active:true,label:"current",email:"a@b",token:"private"}]}});
 }else if(method==="authenticate"){
   if(mode==="parallel"){
     current=id;
     for(const n of [101,102])send({id:n,method:"elicitation/create",params:{requestId:id,mode:"form",message:String(n),requestedSchema:{type:"object"}}});
     return;
   }
   if(mode==="withdraw"){
     current=id;
     send({id:98,method:"elicitation/create",params:{requestId:id,mode:"form",message:"Test",requestedSchema:{type:"object"}}});
     send({method:"$/cancel_request",params:{requestId:98}});
     return;
   }
   if(mode==="interactive"){
     current=id;
     send({id:91,method:"elicitation/create",params:{requestId:"wrong",mode:"url",url:"https://example.org",elicitationId:"other",message:"wrong parent"}});
     return;
   }
   if(mode.startsWith("codefree")){
     if(params.methodId!=="codefree-browser")process.exit(7);
     const server=createServer((req,res)=>{
       const target=new URL(req.url,"http://127.0.0.1");
       if(req.headers.origin!=="https://www.srdcloud.cn" || target.pathname!=="/oauth2callback" ||
          target.searchParams.get("code")!=="a+/=" || target.searchParams.get("randomCode")!=="1234")process.exit(8);
       appendFileSync(log,"callback\n");
       res.end();
       server.close();
       setTimeout(()=>send(mode==="codefree-fail"?{id,error:{code:-32000,message:"private"}}:{id,result:{}}),200);
     });
     server.listen(0,"127.0.0.1",()=>{
       const url=new URL("https://www.srdcloud.cn/login/oauth/authorize");
       url.search=new URLSearchParams({response_type:"code",redirect_uri:"https://www.srdcloud.cn/login/oauth-srdcloud-redirect",
         code_challenge:"test",state:Buffer.from("http://127.0.0.1:"+server.address().port+"/oauth2callback?from=codefree-o&randomCode=1234").toString("base64")});
       console.error("private "+url.href);
       console.error(url.href);
     });
     return;
   }
   if(mode==="gateway-login" && params.methodId===mode){send({id,result:{}});return;}
   if(params.methodId!=="api-key"||params._meta["api-key"].apiKey!=="test-key")process.exit(3);
   if(mode==="fail")send({id,error:{code:-32603,message:"private test-key"}});
   else send({id,result:{}});
 }else if(method==="logout")send({id,result:{}});
 else process.exit(4);
});
"#).unwrap();
    let registration = json!({"engine":engine,"name":"local","command":node_executable(),"args":[fixture,mode,dir.join("methods")],"enabled":enabled});
    std::fs::write(dir.join(format!("{engine}.json")), registration.to_string()).unwrap();
    registration
}

#[tokio::test]
async fn doctor_only_initializes_enabled_curated_agents_and_rejects_v2() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("engines/acp/agents");
    register_peer(&dir, "codex", "normal", true);
    register_peer(&dir, "acp-antigravity-acp", "v2", false);
    register_peer(&dir, "acp-custom", "v2", true);
    register_peer(&dir, "acp-codefree-o", "codefree-out", true);
    let mut command = Command::new(HOST);
    command
        .arg("--doctor")
        .env("CODEXLY_HOME", root.path())
        .env("HOME", root.path())
        .env("USERPROFILE", root.path())
        .env("SHELL", root.path().join("no-shell"))
        .env("CODEXLY_LAN_PASSWORD", "private")
        .kill_on_drop(true);
    let output = timeout(Duration::from_secs(6), command.output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        json!({"protocol":"codexly-acp-host/1","agents":[
            {"engine":"codex","name":"Codex","appServerVersion":"0.180.0"},
            {"engine":"acp-codefree-o","name":"acp-codefree-o","protocolVersion":1}
        ]})
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\ninitialize\n"
    );
    register_peer(&dir, "acp-codefree-o", "v2", true);
    let failed = command.output().await.unwrap();
    assert!(!failed.status.success());
    assert!(failed.stdout.is_empty());
    assert!(!root.path().join("state-v2.sqlite3").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn quota_cancellation_stops_the_only_native_request() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut registration = register_peer(&dir, "codex", "quota-wait", true);
    let cli = root.path().join("quota");
    std::fs::write(
        &cli,
        r#"#!/bin/sh
read -r init
echo '{"id":1,"result":{"userAgent":"codexly/0.180.0"}}'
read -r ready
read -r quota
echo "$quota" > "$HOME/called"
read -r extra
"#,
    )
    .unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
    registration["env"] = json!({"CODEX_PATH":cli});
    std::fs::write(dir.join("codex.json"), registration.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":1,"method":"agent.quota","params":{"engine":"codex"}}))
        .await;
    timeout(Duration::from_secs(5), async {
        while !std::fs::read_to_string(root.path().join("called"))
            .unwrap_or_default()
            .contains("account/rateLimits/read")
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.send(json!({"cancelId":1})).await;
    assert!(peer.read().await["error"].is_string());
    peer.finish(true).await;
    assert!(!dir.join("methods").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn quota_native_commands_only_exchange_read_only_control_frames() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut peer = Peer::new(root.path());
    let cli = root.path().join("quota cli");
    std::fs::write(
        &cli,
        "#!/bin/sh\nexec \"$REAL_NODE\" \"$HOME/control.mjs\" \"$@\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::write(root.path().join("control.mjs"),r#"
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
const args=process.argv.slice(2);
const send=data=>console.log(JSON.stringify(data));
let ready=false;
createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);
 if(args[0]==='app-server'){
   if(q.method==='initialize'){
     assert.equal(q.params.clientInfo.name,"codexly");
     assert.equal(q.jsonrpc,undefined);
     send({method:"account/updated",params:{}});
     send({id:1,result:{userAgent:"codexly/0.180.0"}});
     return;
   }
   if(q.method==='initialized'){ready=true;return;}
   assert(ready);
   assert.deepEqual(q,{id:2,method:"account/rateLimits/read"});
   if(process.env.SIGNED_OUT)send({id:2,error:{message:"not logged in private"}});
   else send({id:2,result:{rateLimitsByLimitId:{
     codex:{primary:{windowDurationMins:10080,usedPercent:100,resetsAt:1800000000}},
     spark:{limitName:"Spark",primary:{windowDurationMins:300,usedPercent:70,resetsAt:1800000060}}}}});
 }
});
"#).unwrap();
    let engine = "codex";
    let key = "CODEX_PATH";
    let mut record = register_peer(&dir, engine, "minimal", true);
    record["env"] = json!({"REAL_NODE":record["command"],(key):cli});
    let file = dir.join(format!("{engine}.json"));
    std::fs::write(&file, record.to_string()).unwrap();
    let params = json!({"engine":engine});
    let page = peer.agents(&db, "agent.quota", params.clone()).await;
    let view = &page["result"];
    assert_eq!(view["sevenDay"], 0, "{page}");
    assert!(!dir.join("methods").exists());
    assert_eq!(view["sevenDayResetAt"], "2027-01-15T08:00:00.000Z");
    assert_eq!(
        view["meters"][0],
        json!({"label":"Spark · 5h","remaining":30,"resetAt":"2027-01-15T08:01:00.000Z"})
    );
    record["env"]["SIGNED_OUT"] = json!("1");
    std::fs::write(file, record.to_string()).unwrap();
    let login = peer.agents(&db, "agent.quota", params).await;
    assert_eq!(login["result"]["reason"], "LOGIN_REQUIRED");
    assert!(!login.to_string().contains("private"));
    peer.finish(true).await;
}

#[tokio::test]
async fn quota_copilot_handles_fragmented_and_oversize_frames() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut peer = Peer::new(root.path());
    let engine = "acp-github-copilot-cli";
    let mut record = register_peer(&dir, engine, "minimal", true);
    let js = r#"
if(process.argv.slice(1).join(" ")!=="--headless --no-auto-update --stdio")process.exit(2);
process.stdin.once("data",data=>{
 const request=JSON.parse(data.toString().split("\r\n\r\n")[1]);
 if(request.method!=="account.getQuota")process.exit(3);
 if(process.env.LARGE){process.stdout.write("Content-Length: 2097153\r\n\r\n");return;}
 const body=JSON.stringify({id:2,result:{quotaSnapshots:{chat:{remainingPercentage:0,resetDate:"2027-01-15"},completions:{entitlementRequests:-1}}}});
 process.stdout.write("Content-Length: "+Buffer.byteLength(body)+"\r\n");
 setTimeout(()=>process.stdout.write("\r\n"+body),10);
});
"#;
    record["args"] = json!(["-e", js, "--", "--acp"]);
    let file = dir.join(format!("{engine}.json"));
    std::fs::write(&file, record.to_string()).unwrap();
    let params = json!({"engine":engine});
    let page = peer.agents(&db, "agent.quota", params.clone()).await;
    assert_eq!(
        page["result"]["meters"],
        json!([{"label":"chat","remaining":0,"unlimited":false,"resetAt":"2027-01-15"},{"label":"completions","remaining":null,"unlimited":true}]),
        "{page}"
    );
    record["env"] = json!({"LARGE":"1"});
    std::fs::write(file, record.to_string()).unwrap();
    assert!(peer.agents(&db, "agent.quota", params).await["error"].is_string());
    peer.finish(true).await;
}

#[tokio::test]
async fn quota_prioritizes_new_notifications_and_validates_negotiated_extensions() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut peer = Peer::new(root.path());
    let engine = "acp-custom";
    for mode in [
        "quota",
        "quota-ext",
        "quota-fallback",
        "quota-invalid",
        "minimal",
    ] {
        register_peer(&dir, engine, mode, true);
        let response = peer
            .agents(&db, "agent.quota", json!({"engine":engine}))
            .await;
        assert!(!response.to_string().contains("private"));
        let page = &response["result"];
        match mode {
            "quota" => assert_eq!(
                page,
                &json!({"fiveHour":0,"sevenDay":75,"reason":null,"sevenDayResetAt":"2027-01-15T08:00:00.000Z","meters":[{"label":"月度","remaining":90,"resetAt":"2027-01-15"},{"label":"Spark · PT5H","remaining":null}]}),
                "{response}"
            ),
            "quota-invalid" => assert_eq!(response["error"], "ACP_HOST_REQUEST_FAILED"),
            "minimal" => assert_eq!(page["reason"], "UNSUPPORTED"),
            _ => {
                assert_eq!(page["tier"], "L1", "{response}");
                assert_eq!(page["workdaySchedule"]["timeZone"], "Asia/Shanghai");
                assert_eq!(page["meters"][0]["unlimited"], true);
            }
        }
    }
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\nquota/status\ninitialize\n_codexly/account/quota\ninitialize\nquota/status\n_codexly/account/quota\ninitialize\n_codexly/account/quota\ninitialize\n"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn defaults_map_only_exact_legacy_modes_and_never_write_on_read() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    let old = base.join("settings/acp-custom.json");
    std::fs::create_dir_all(old.parent().unwrap()).unwrap();
    let original = r#"{"version":1,"configured":false,"values":{},"legacy":{"_codexly_v1_mode":"plan","unknown":"private"}}"#;
    std::fs::write(&old, original).unwrap();
    let mut peer = Peer::new(root.path());
    for engine in ["codex", "acp-custom"] {
        register_peer(&dir, engine, "modes", true);
        let page = peer
            .agents(&db, "settings.read", json!({"engine":engine}))
            .await;
        let current = if engine == "codex" { "alpha" } else { "plan" };
        assert_eq!(
            page["result"]["configOptions"][0]["currentValue"], current,
            "{page}"
        );
        assert!(!page.to_string().contains("private"));
        assert_eq!(std::fs::read_to_string(&old).unwrap(), original);
    }
    let request = |mode: &str| json!({"engine":"acp-custom","changes":{"_codexly_v1_mode":mode}});
    let failed = peer
        .agents(&db, "agent.legacyDefaults", request("allow-all"))
        .await;
    assert!(failed["error"].is_string());
    assert_eq!(std::fs::read_to_string(&old).unwrap(), original);
    let page = peer
        .agents(&db, "agent.legacyDefaults", request("ask"))
        .await;
    assert_eq!(
        page["result"]["defaults"],
        json!({"_codexly_v1_mode":"ask"}),
        "{page}"
    );
    let page = peer
        .agents(&db, "settings.read", json!({"engine":"acp-custom"}))
        .await;
    assert_eq!(page["result"]["defaults"]["_codexly_v1_mode"], "ask");
    assert_eq!(page["result"]["unmappedLegacy"], json!(["unknown"]));
    peer.finish(true).await;
}

#[tokio::test]
async fn defaults_reject_invalid_input_and_close_unregistered_sessions_before_any_change() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    let engine = "acp-custom";
    register_peer(&dir, engine, "settings", true);
    let mut peer = Peer::new(root.path());
    peer.send(
        json!({"id":1,"method":"settings.write","params":{"engine":engine,"values":{"flag":1}}}),
    )
    .await;
    assert!(peer.read().await["error"].is_string());
    assert!(!dir.join("methods").exists());
    peer.send(
        json!({"id":2,"method":"settings.write","params":{"engine":engine,"values":{"flag":true}}}),
    )
    .await;
    let frame = peer.read().await;
    assert_eq!(frame["operation"], "acp.session.background");
    peer.send(json!({"catalogId":frame["catalogId"],"error":"private"}))
        .await;
    assert_eq!(
        peer.read().await,
        json!({"id":2,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\nsession/new\nsession/close\n"
    );
    assert!(!base.join("settings").exists());
    peer.finish(true).await;
}

#[tokio::test]
async fn defaults_reject_concurrent_edits_and_preserve_unknown_ids_for_correction() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let engine = "acp-custom";
    register_peer(&base.join("agents"), engine, "settings", true);
    let mut peer = Peer::new(root.path());
    peer.send(
        json!({"id":1,"method":"settings.write","params":{"engine":engine,"values":{"pick":"a"}}}),
    )
    .await;
    let file = base.join("settings/acp-custom.json");
    let changed = json!({"version":1,"configured":true,"values":{"pick":"gone","missing":true}});
    for op in [
        "acp.session.background",
        "acp.storage.read",
        "acp.storage.claim",
        "acp.storage.release",
    ] {
        let frame = peer.read().await;
        assert_eq!(frame["operation"], op, "{frame}");
        if op == "acp.storage.claim" {
            std::fs::write(&file, changed.to_string()).unwrap();
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert!(peer.read().await["error"].is_string());
    let page = peer
        .agents(&db, "settings.read", json!({"engine":engine}))
        .await;
    assert_eq!(
        page["result"]["invalidDefaults"],
        json!(["pick", "missing"]),
        "{page}"
    );
    assert_eq!(std::fs::read_to_string(file).unwrap(), changed.to_string());
    peer.finish(true).await;
}

#[tokio::test]
async fn defaults_restore_model_before_effort_and_keep_background_sessions_private() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let engine = "acp-custom";
    register_peer(&base.join("agents"), engine, "settings", true);
    std::fs::create_dir_all(base.join("settings")).unwrap();
    let file = base.join("settings/acp-custom.json");
    let saved = json!({"version":1,"configured":false,"values":{},"legacy":{"model":"b","reasoningEffort":"high","unknownOption":"private"},"retainedValues":{"old":"private"}});
    std::fs::write(&file, saved.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":engine});
    let page = peer.agents(&db, "settings.read", params.clone()).await;
    assert_eq!(
        page["result"]["defaults"],
        json!({"pick":"b","effort":"high"}),
        "{page}"
    );
    assert_eq!(
        page["result"]["unmappedLegacy"],
        json!(["unknownOption", "old"])
    );
    assert!(!page.to_string().contains("private"));
    let page = peer.agents(&db, "agent.models", params).await;
    let models = &page["result"]["data"];
    assert_eq!(models[0]["supportedReasoningEfforts"], json!([]));
    assert_eq!(models[1]["isDefault"], true);
    assert_eq!(models[1]["defaultReasoningEffort"], "high");
    assert_eq!(
        models[1]["supportedReasoningEfforts"][1],
        json!({"id":"high","description":"High"})
    );
    assert_eq!(std::fs::read_to_string(file).unwrap(), saved.to_string());
    assert_eq!(
        db.call("acp.session.background.list", json!({"engine":engine}))
            .await
            .unwrap(),
        json!(["hidden-session"])
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn defaults_commit_only_after_close_and_retain_displaced_values() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    let engine = "acp-custom";
    let file = base.join("settings/acp-custom.json");
    let mut peer = Peer::new(root.path());
    let write = json!({"engine":engine,"values":{"flag":true,"effort":"high","pick":"b"}});
    register_peer(&dir, engine, "settings-fail", true);
    assert!(peer.agents(&db, "settings.write", write.clone()).await["error"].is_string());
    assert!(!file.exists());
    register_peer(&dir, engine, "settings-closed", true);
    let page = peer.agents(&db, "settings.write", write.clone()).await;
    assert_eq!(page["result"]["defaults"], write["values"], "{page}");
    register_peer(&dir, engine, "settings", true);
    let page = peer
        .agents(
            &db,
            "settings.config.write",
            json!({"engine":engine,"configId":"pick","value":"a"}),
        )
        .await;
    assert_eq!(
        page["result"]["defaults"],
        json!({"effort":"low","flag":true,"pick":"a"}),
        "{page}"
    );
    assert_eq!(page["result"]["unmappedLegacy"], json!(["effort"]));
    let bytes = std::fs::read(&file).unwrap();
    let stored: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(stored["retainedValues"], json!({"effort":"high"}));
    assert_eq!(stored["values"], page["result"]["defaults"]);
    assert!(
        peer.agents(
            &db,
            "settings.write",
            json!({"engine":engine,"values":{"effort":"high"}})
        )
        .await["error"]
            .is_string()
    );
    assert_eq!(std::fs::read(file).unwrap(), bytes);
    peer.finish(true).await;
}

#[tokio::test]
async fn inspection_preserves_notification_order_and_redacts_vendor_fields() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut peer = Peer::new(root.path());
    for mode in ["normal", "push", "legacy", "minimal"] {
        register_peer(&dir, "acp-custom", mode, true);
        peer.send(json!({"id":1,"method":"agent.inspect","params":{"engine":"acp-custom"}}))
            .await;
        let frame = peer.read().await;
        assert!(!frame.to_string().contains("private"));
        let profile = &frame["result"];
        assert_eq!(profile["engine"], "acp-custom", "{frame}");
        assert_eq!(
            profile["authMethods"],
            json!([{"id":"browser","name":"login"},{"id":"tty","name":"terminal","type":"terminal"}])
        );
        match mode {
            "normal" => {
                assert_eq!(profile["providerConfiguration"], true);
                assert_eq!(
                    profile["authStatus"],
                    json!({"kind":"account","label":"current","account":{"email":"a@b"}})
                );
            }
            "push" => assert_eq!(profile["authStatus"]["kind"], "none"),
            "legacy" => assert_eq!(
                profile["authStatus"],
                json!({"kind":"gateway","label":"Custom","account":{"email":"a@b","plan":"pro"}})
            ),
            _ => assert!(profile.get("authStatus").is_none()),
        }
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn unknown_standard_status_cannot_restore_legacy_account() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "acp-custom", "unknown", true);
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":1,"method":"agent.inspect","params":{"engine":"acp-custom"}}))
        .await;
    // 标准状态未知时，宿主最多再等 5.5 秒确认通知。
    let mut line = String::new();
    timeout(Duration::from_secs(9), peer.output.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let frame: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(frame["result"]["engine"], "acp-custom");
    assert!(frame["result"].get("authStatus").is_none(), "{frame}");
    peer.finish(true).await;
}

#[tokio::test]
async fn authentication_limits_method_and_engine_and_redacts_failures() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let db = LocalCatalog::at(root.path()).unwrap();
    let cache = root.path().join("宿主 data/settings-cache");
    std::fs::create_dir_all(&cache).unwrap();
    let snapshot = cache.join("codex.json");
    std::fs::write(&snapshot, "old").unwrap();
    let mut peer = Peer::new(root.path());
    register_peer(&dir, "acp-custom", "normal", true);
    peer.send(json!({"id":1,"method":"agent.authenticate","params":{"engine":"acp-custom","methodId":"api-key"}})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    assert!(!dir.join("methods").exists());
    for (engine, method, mode, ok) in [
        ("acp-custom", "api-key", "normal", false),
        ("codex", "tty", "normal", false),
        ("codex", "missing", "normal", false),
        ("codex", "api-key", "fail", false),
        ("codex", "api-key", "normal", true),
    ] {
        register_peer(&dir, engine, mode, true);
        let mut params = json!({"engine":engine,"methodId":method});
        if method == "api-key" {
            params["credentials"] = json!({"apiKey":"test-key"});
        }
        let reply = peer.agents(&db, "agent.authenticate", params).await;
        if ok {
            assert_eq!(reply, json!({"id":7,"result":{}}));
        } else {
            assert_eq!(reply, json!({"id":7,"error":"ACP_HOST_REQUEST_FAILED"}));
        }
        assert_eq!(snapshot.exists(), !ok);
    }
    std::fs::write(&snapshot, "old").unwrap();
    assert_eq!(
        peer.agents(&db, "agent.logout", json!({"engine":"codex"}))
            .await,
        json!({"id":7,"result":{}})
    );
    assert!(!snapshot.exists());
    let calls = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(
        calls,
        "initialize\ninitialize\ninitialize\naccount/login/start\ninitialize\naccount/login/start\ninitialize\naccount/read\naccount/logout\n"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn pending_setup_allows_only_connection_and_stale_completion_cannot_reenable() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut registration = register_peer(&dir, "codex", "normal", false);
    let mut pending = registration.clone();
    pending["setupPending"] = json!(true);
    std::fs::write(dir.join("codex.json"), pending.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex"});
    for method in ["agent.quota", "settings.read", "catalog.import"] {
        assert!(peer.agents(&db, method, params.clone()).await["error"].is_string());
    }
    assert!(!dir.join("methods").exists());
    let page = peer
        .agents(&db, "settings.snapshot.refresh", params.clone())
        .await;
    assert_eq!(
        page["result"]["profile"]["authStatus"]["kind"], "account",
        "{page}"
    );
    let mut finish = registration.clone();
    finish["enabled"] = json!(true);
    finish["completeSetup"] = json!(true);
    let enabled = peer
        .agents(&db, "agents.configure", json!({"registration":finish}))
        .await;
    assert_eq!(enabled["result"]["agents"][0]["enabled"], true, "{enabled}");
    assert!(enabled["result"]["agents"][0].get("setupPending").is_none());
    let cached = peer
        .agents(&db, "settings.snapshot.read", params.clone())
        .await;
    assert_eq!(cached["result"], page["result"]);
    registration["enabled"] = json!(false);
    let off = peer
        .agents(
            &db,
            "agents.configure",
            json!({"registration":registration}),
        )
        .await;
    assert_eq!(off["result"]["agents"][0]["enabled"], false);
    let stale = peer
        .agents(&db, "agents.configure", json!({"registration":finish}))
        .await;
    assert!(stale["error"].is_string());
    for method in [
        "settings.snapshot.refresh",
        "agent.inspect",
        "providers.list",
    ] {
        assert!(peer.agents(&db, method, params.clone()).await["error"].is_string());
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn toggles_only_change_unchanged_registrations_without_launching_agents() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut peer = Peer::new(root.path());
    let mut input = register_peer(&dir, "codex", "push", false);
    // 旧版待自动启用的登记仍可读，但不能成为停用时的身份查询通行证。
    let mut legacy = input.clone();
    legacy["autoEnablePending"] = json!(true);
    std::fs::write(dir.join("codex.json"), legacy.to_string()).unwrap();
    assert!(
        peer.agents(&db, "agent.inspect", json!({"engine":"codex"}))
            .await["error"]
            .is_string()
    );
    for enabled in [true, false, true, false] {
        input["enabled"] = json!(enabled);
        let reply = peer
            .agents(&db, "agents.configure", json!({"registration":input}))
            .await;
        assert_eq!(reply["result"]["agents"][0]["enabled"], enabled, "{reply}");
        for method in ["settings.snapshot.read", "settings.cache.read"] {
            let cached = peer.agents(&db, method, json!({"engine":"codex"})).await;
            assert_eq!(cached.get("result"), Some(&Value::Null), "{cached}");
        }
        assert!(!dir.join("methods").exists());
    }
    assert!(
        peer.agents(&db, "agent.inspect", json!({"engine":"codex"}))
            .await["error"]
            .is_string()
    );
    assert!(!dir.join("methods").exists());
    let mut input = register_peer(&dir, "codex", "normal", false);
    input["enabled"] = json!(true);
    peer.send(json!({"id":8,"method":"agents.configure","params":{"registration":input}}))
        .await;
    let read = peer.read().await;
    assert_eq!(read["operation"], "acp.storage.read");
    // 提交开关时尚未获得目录锁，模拟其他宿主替换了命令。
    let changed = register_peer(&dir, "codex", "minimal", false);
    peer.send(db.acp_response(read).await).await;
    loop {
        let frame = peer.read().await;
        if frame.get("id").is_some() {
            assert_eq!(frame["error"], "ACP_HOST_REQUEST_FAILED");
            break;
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert_eq!(
        serde_json::from_slice::<Value>(&std::fs::read(dir.join("codex.json")).unwrap()).unwrap(),
        changed
    );
    register_peer(&dir, "codex", "normal", false);
    let reply = peer
        .agents(&db, "agents.configure", json!({"registration":input}))
        .await;
    assert_eq!(reply["result"]["agents"][0]["enabled"], true);
    // 改动启动环境或命令必须重新授权，不能和启用合并为一次写入。
    for (key, value) in [
        ("env", json!({"MODE":"new"})),
        ("command", json!("new-command")),
    ] {
        input[key] = value;
        let reply = peer
            .agents(&db, "agents.configure", json!({"registration":input}))
            .await;
        assert_eq!(reply["result"]["agents"][0]["enabled"], false, "{reply}");
    }
    assert!(!dir.join("methods").exists());
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn cancelling_handshake_reaps_agent_and_keeps_host_responsive() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "codex", "hang", true);
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":1,"method":"agent.inspect","params":{"engine":"codex"}}))
        .await;
    let pid = timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(text) = std::fs::read_to_string(dir.join("methods.pid"))
                && let Ok(pid) = text.parse::<i32>()
            {
                break nix::unistd::Pid::from_raw(pid);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.send(json!({"id":2,"method":"agents.progress"})).await;
    assert_eq!(peer.read().await["id"], 2);
    peer.send(json!({"cancelId":1})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    timeout(Duration::from_secs(3), async {
        while nix::sys::signal::kill(pid, None) != Err(nix::errno::Errno::ESRCH) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.finish(true).await;
}

#[cfg(unix)]
fn register_agy_peer(dir: &Path, mode: &str) {
    use std::os::unix::fs::PermissionsExt;
    let engine = "acp-antigravity-acp";
    let mut input = register_peer(dir, engine, mode, true);
    let wrapper = dir.join("agy");
    std::fs::write(&wrapper, "#!/bin/sh\nexec \"$TEST_NODE\" \"$TEST_PEER\"\n").unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    input["env"] = json!({"TEST_NODE":input["command"],"TEST_PEER":input["args"][0],"TEST_MODE":mode,"TEST_LOG":dir.join("methods")});
    input["args"] = if mode.ends_with("-workers") {
        json!(["acp", "--process-per-session"])
    } else {
        json!(["acp"])
    };
    input["command"] = json!(wrapper);
    std::fs::write(dir.join(format!("{engine}.json")), input.to_string()).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn antigravity_restores_explicit_one_shot_approval_only() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let data = root.join("engines/acp");
    let db = LocalCatalog::at(root).unwrap();
    register_agy_peer(&data.join("agents"), "resume-agy-approval");
    db.call("task.put",json!({"id":"t","provider":"acp-antigravity-acp","projectId":null,"cwd":root.canonicalize().unwrap(),"sessionId":"hidden-session","title":"测试","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::in_directory(root, "", &data);
    let config = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.write",
        json!({"taskId":"t","configId":"_codexly_antigravity_approval","value":"never"}),
    )
    .await;
    assert_eq!(
        config["result"].as_array().unwrap().last().unwrap()["currentValue"],
        "never"
    );
    peer.finish(true).await;
    // 模拟桌面接手 Web 的临时会话，从上一个宿主实际写入的绑定恢复工作目录。
    let task = db.owned_task("temporary", "t").await.unwrap();
    use codexly_service::acp_workspace::Access;
    let (scope, cwd) = Access::Managed(root).task(&db, &task).await.unwrap();
    let web = Access::Configured {
        default: &data,
        alias: &data,
        roots: &[root.to_owned()],
    };
    assert_eq!(web.task(&db, &task).await.unwrap(), (scope.clone(), cwd));
    let mut peer = Peer::in_directory(root, "", &data);
    let mut req = json!({"id":1,"method":"prompt.start","scope":scope});
    req["params"] = json!({"taskId":"t","input":{"text":"测试","images":[],"files":[],"textAttachments":[],"skills":[]}});
    peer.send(req).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
            continue;
        }
        assert!(frame.get("error").is_none(), "{frame}");
        assert_ne!(frame["event"]["type"], "pending_request.created");
        if frame["event"]["type"] == "turn.completed" {
            assert_eq!(frame["event"]["payload"]["turn"]["status"], "completed");
            break;
        }
    }
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn antigravity_probe_registers_only_successful_sessions_and_closes_them() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let db = LocalCatalog::at(root.path()).unwrap();
    let mut peer = Peer::new(root.path());
    let engine = "acp-antigravity-acp";
    for mode in ["signed-out", "agy"] {
        register_agy_peer(&dir, mode);
        let profile = peer
            .agents(&db, "agent.inspect", json!({"engine":engine}))
            .await;
        let snapshot = peer
            .agents(&db, "settings.snapshot.refresh", json!({"engine":engine}))
            .await;
        assert_eq!(
            snapshot["result"]["profile"], profile["result"],
            "{snapshot}"
        );
        assert_eq!(snapshot["result"]["defaults"].is_object(), mode == "agy");
        let sessions = db
            .call("acp.session.background.list", json!({"engine":engine}))
            .await
            .unwrap();
        if mode == "agy" {
            assert_eq!(
                profile["result"]["authStatus"]["kind"], "account",
                "{profile}"
            );
            assert_eq!(sessions, json!(["hidden-session"]));
        } else {
            assert_eq!(profile["result"]["authStatus"]["kind"], "none", "{profile}");
            assert_eq!(sessions, json!([]));
        }
    }
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\nsession/new\ninitialize\nsession/new\ninitialize\nsession/new\nsession/close\ninitialize\nsession/new\nsession/close\n"
    );
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn codefree_browser_login_binds_one_answer_to_the_original_process() {
    use std::os::unix::fs::PermissionsExt;
    let engine = "acp-codefree-o";
    let attempt = "4ca3edb4-e4d8-4f47-9497-5a25af3719b1";
    for mode in [
        "codefree",
        "codefree-fail",
        "codefree-cancel",
        "codefree-auto",
    ] {
        let root = tempfile::tempdir().unwrap();
        let db = LocalCatalog::at(root.path()).unwrap();
        let dir = root.path().join("宿主 data/agents");
        let bin = root.path().join("bin space");
        std::fs::create_dir(&bin).unwrap();
        let opener = bin.join(if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        });
        std::fs::write(&opener, "#!/bin/sh\necho \"$1\" >> \"$HOME/opened\"\n").unwrap();
        std::fs::set_permissions(&opener, std::fs::Permissions::from_mode(0o700)).unwrap();
        register_peer(&dir, engine, mode, true);
        let mut peer = Peer::new(root.path());
        let status = peer
            .agents(&db, "agent.inspect", json!({"engine":engine}))
            .await;
        assert_eq!(status["result"]["authStatus"]["kind"], "none");
        let missing = peer
            .agents(
                &db,
                "agent.authenticate",
                json!({"engine":engine,"methodId":"codefree-browser"}),
            )
            .await;
        assert!(missing.get("error").is_some());
        assert!(!dir.join("methods").exists());
        peer.send(json!({"id":1,"method":"agent.authenticate","params":{"engine":engine,"methodId":"codefree-browser","attemptId":attempt}})).await;
        let poll = json!({"engine":engine,"input":{"attemptId":attempt}});
        let requests = timeout(Duration::from_secs(5), async {
            loop {
                let frame = peer
                    .agents(&db, "agent.authElicitation", poll.clone())
                    .await;
                // shell 重定向会先创建空文件，等模拟浏览器写完一行再断言。
                if frame["result"] != json!([])
                    && std::fs::read_to_string(root.path().join("opened"))
                        .is_ok_and(|line| line.ends_with('\n'))
                {
                    break frame["result"].clone();
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(requests[0]["fields"][0]["id"], "code");
        assert_eq!(requests[1]["externalStatus"], "opened");
        assert!(!requests.to_string().contains("private"));
        assert_eq!(
            std::fs::read_to_string(root.path().join("opened")).unwrap(),
            format!("{}\n", requests[1]["url"].as_str().unwrap())
        );
        let other = json!({"engine":engine,"input":{"attemptId":uuid::Uuid::new_v4().to_string()}});
        assert_eq!(
            peer.agents(&db, "agent.authElicitation", other).await["result"],
            json!([])
        );
        if mode == "codefree-cancel" {
            peer.send(json!({"cancelId":1})).await;
        } else if mode == "codefree-auto" {
            // 模拟浏览器直连厂商进程，宿主不接收授权码。
            use base64::{Engine as _, engine::general_purpose::STANDARD};
            let link = reqwest::Url::parse(requests[1]["url"].as_str().unwrap()).unwrap();
            let state = link.query_pairs().find(|(k, _)| k == "state").unwrap().1;
            let callback = String::from_utf8(STANDARD.decode(state.as_bytes()).unwrap()).unwrap();
            assert!(callback.starts_with("http://127.0.0.1:"));
            let response = reqwest::Client::builder()
                .no_proxy()
                .build()
                .unwrap()
                .get(format!("{callback}&code=a%2B%2F%3D"))
                .header("origin", "https://www.srdcloud.cn")
                .send()
                .await
                .unwrap();
            assert!(response.status().is_success());
        } else {
            let answer = |code: &str| {
                json!({"engine":engine,"input":{"attemptId":attempt,"requestId":requests[0]["requestId"],
                "resolution":{"action":"accept","content":{"code":code}}}})
            };
            assert!(
                peer.agents(&db, "agent.authElicitation", answer("bad&code"))
                    .await
                    .get("error")
                    .is_some()
            );
            let accepted = peer
                .agents(&db, "agent.authElicitation", answer("a+/="))
                .await;
            assert_eq!(accepted["result"], json!([requests[1]]));
            assert!(
                peer.agents(&db, "agent.authElicitation", answer("a+/="))
                    .await
                    .get("error")
                    .is_some()
            );
        }
        let result = loop {
            let reply = peer.read().await;
            if reply.get("catalogId").is_none() {
                break reply;
            }
            peer.send(db.acp_response(reply).await).await;
        };
        assert_eq!(result["id"], 1);
        assert_eq!(
            result.get("result").is_some(),
            matches!(mode, "codefree" | "codefree-auto"),
            "{result}"
        );
        assert!(!result.to_string().contains("private"));
        assert_eq!(
            peer.agents(&db, "agent.authElicitation", poll).await["result"],
            json!([])
        );
        let log = std::fs::read_to_string(dir.join("methods")).unwrap();
        assert_eq!(
            log.matches("callback").count(),
            usize::from(mode != "codefree-cancel")
        );
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn codefree_existing_account_does_not_restart_authorization() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let engine = "acp-codefree-o";
    register_peer(&dir, engine, "codefree-in", true);
    let home = root.path().join(".codefree-o/.local/share");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("codefree.json"), "{}").unwrap();
    let mut peer = Peer::new(root.path());
    let profile = peer
        .agents(&db, "agent.inspect", json!({"engine":engine}))
        .await;
    assert_eq!(profile["result"]["authStatus"]["kind"], "account");
    let login=peer.agents(&db,"agent.authenticate",json!({"engine":engine,"methodId":"codefree-browser","attemptId":uuid::Uuid::new_v4().to_string()})).await;
    assert_eq!(login["result"], json!({}));
    let logout = peer
        .agents(&db, "agent.logout", json!({"engine":engine}))
        .await;
    assert_eq!(logout["result"], json!({}));
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\ninitialize\ninitialize\nlogout\n"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn provider_routes_survive_restart_without_exposing_or_retargeting_credentials() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data");
    let engine = "acp-custom";
    register_peer(&dir.join("agents"), engine, "push", true);
    let path = dir.join("settings/acp-custom.json");
    let cache = dir.join("settings-cache/acp-custom.json");
    std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
    std::fs::write(&cache, "old").unwrap();
    let read = || serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap();
    let mut peer = Peer::new(root.path());
    let mut config = json!({"providerId":"gateway","apiType":"openai","baseUrl":"https://first.example","headers":{"Authorization":"private"}});
    for _ in 0..2 {
        let page = peer
            .agents(
                &db,
                "providers.set",
                json!({"engine":engine,"config":config}),
            )
            .await;
        assert_eq!(page["result"]["restartRequired"], true, "{page}");
        assert!(!page.to_string().contains("private"));
        assert_eq!(
            page["result"]["providers"][0]["current"],
            json!({"apiType":"openai","baseUrl":"https://first.example"})
        );
        assert_eq!(
            read()["providers"]["gateway"]["headers"]["Authorization"],
            "private"
        );
        config.as_object_mut().unwrap().remove("headers");
    }
    assert!(!cache.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o077,
            0
        );
    }
    let params = json!({"engine":engine});
    assert_eq!(
        peer.agents(&db, "providers.list", params.clone()).await["result"]["restartRequired"],
        true
    );
    peer.finish(true).await;
    let mut peer = Peer::new(root.path());
    let profile = peer.agents(&db, "agent.inspect", params.clone()).await;
    assert_eq!(profile["result"]["authStatus"]["kind"], "none");
    assert_eq!(
        profile["result"]["connection"],
        json!({"source":"application","providerId":"gateway","apiType":"openai","baseUrl":"https://first.example","hasCredentials":true})
    );
    assert!(!profile.to_string().contains("private"));
    config["baseUrl"] = json!("https://second.example");
    let page = peer
        .agents(
            &db,
            "providers.set",
            json!({"engine":engine,"config":config}),
        )
        .await;
    assert_eq!(
        page["result"]["providers"][0]["current"]["baseUrl"],
        config["baseUrl"]
    );
    assert_eq!(read()["providers"]["gateway"]["headers"], json!({}));
    let off = peer
        .agents(
            &db,
            "providers.disable",
            json!({"engine":engine,"providerId":"gateway"}),
        )
        .await;
    assert_eq!(off["result"]["providers"][0]["current"], Value::Null);
    assert_eq!(read()["disabledProviders"], json!(["gateway"]));
    assert_eq!(read()["providers"], json!({}));
    let page = peer.agents(&db, "providers.list", params.clone()).await;
    assert!(page.get("result").is_some());
    assert!(
        std::fs::read_to_string(dir.join("agents/methods"))
            .unwrap()
            .ends_with("initialize\nproviders/list\nproviders/disable\nproviders/list\n")
    );
    peer.agents(
        &db,
        "providers.set",
        json!({"engine":engine,"config":config}),
    )
    .await;
    assert_eq!(read()["disabledProviders"], json!([]));
    assert_eq!(
        peer.agents(&db, "agent.logout", params).await["result"],
        json!({})
    );
    assert_eq!(read()["providers"], json!({}));
    peer.finish(true).await;
}

#[tokio::test]
async fn provider_repair_rejects_invalid_routes_and_stale_writes() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data");
    let engine = "acp-custom";
    register_peer(&dir.join("agents"), engine, "normal", true);
    let path = dir.join("settings/acp-custom.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut peer = Peer::new(root.path());
    let config =
        json!({"providerId":"gateway","apiType":"openai","baseUrl":"https://second.example"});
    let mut saved = json!({"version":1,"configured":true,"values":{"model":"old"},"providers":{"gateway":{"providerId":"gateway","apiType":"openai","baseUrl":"https://broken.example"}}});
    std::fs::write(&path, saved.to_string()).unwrap();
    let profile = peer
        .agents(&db, "agent.inspect", json!({"engine":engine}))
        .await;
    assert_eq!(
        profile["result"]["providerRestoreFailed"], true,
        "{profile}"
    );
    assert!(profile["result"].get("authStatus").is_none());
    for (field, value) in [
        ("apiType", json!("missing")),
        ("providerId", json!("missing")),
        ("baseUrl", json!("https://user:pass@example.org")),
        ("headers", json!({"foo":"x\r\ny"})),
        ("baseUrl", json!("https://broken.example")),
    ] {
        let mut invalid = config.clone();
        invalid[field] = value;
        let reply = peer
            .agents(
                &db,
                "providers.set",
                json!({"engine":engine,"config":invalid}),
            )
            .await;
        assert_eq!(reply, json!({"id":7,"error":"ACP_HOST_REQUEST_FAILED"}));
    }
    let required = peer
        .agents(
            &db,
            "providers.disable",
            json!({"engine":engine,"providerId":"main"}),
        )
        .await;
    assert!(required.get("error").is_some());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), saved.to_string());
    // 模拟另一宿主在 Agent 接受配置之后、当前宿主获取存储锁之前提交修改。
    for conflict in [true, false] {
        peer.send(
            json!({"id":8,"method":"providers.set","params":{"engine":engine,"config":config}}),
        )
        .await;
        let read = peer.read().await;
        assert_eq!(read["operation"], "acp.storage.read", "{read}");
        assert!(
            read["payload"]["key"]
                .as_str()
                .unwrap()
                .starts_with("settings:")
        );
        if conflict {
            saved["providers"]["gateway"]["baseUrl"] = json!("https://other.example")
        } else {
            saved["values"]["model"] = json!("updated")
        }
        std::fs::write(&path, saved.to_string()).unwrap();
        peer.send(db.acp_response(read).await).await;
        loop {
            let reply = peer.read().await;
            if reply.get("catalogId").is_none() {
                assert_eq!(reply.get("error").is_some(), conflict, "{reply}");
                break;
            }
            peer.send(db.acp_response(reply).await).await;
        }
        let actual: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        if conflict {
            assert_eq!(actual, saved)
        } else {
            assert_eq!(actual["values"]["model"], "updated");
            assert_eq!(actual["providers"]["gateway"]["baseUrl"], config["baseUrl"])
        }
    }
    std::fs::write(&path, "{").unwrap();
    assert!(
        peer.agents(
            &db,
            "providers.set",
            json!({"engine":engine,"config":config})
        )
        .await
        .get("error")
        .is_some()
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{");
    peer.finish(true).await;
}

#[tokio::test]
async fn provider_restore_respects_native_ownership_and_negotiated_capabilities() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data");
    let settings = dir.join("settings");
    std::fs::create_dir_all(&settings).unwrap();
    let agents = dir.join("agents");
    let mut peer = Peer::new(root.path());
    {
        let (engine, key, api) = ("codex", "openai", "openai");
        register_peer(&agents, engine, "normal", true);
        let config = json!({"providerId":key,"apiType":api,"baseUrl":"https://old.example","headers":{"Authorization":"private"}});
        let original =
            json!({"version":1,"configured":false,"values":{},"providers":{(key):config}})
                .to_string();
        let path = settings.join(format!("{engine}.json"));
        std::fs::write(&path, &original).unwrap();
        let profile = peer
            .agents(&db, "agent.inspect", json!({"engine":engine}))
            .await;
        assert_eq!(profile["result"]["authStatus"]["kind"], "account");
        assert!(profile["result"].get("connection").is_none());
        // 旧应用配置即使有密钥，也不能自动下发到原生路由。
        assert_eq!(std::fs::read_to_string(path).unwrap(), original);
    }
    let engine = "acp-custom";
    register_peer(&agents, engine, "minimal", true);
    assert!(
        peer.agents(&db, "providers.list", json!({"engine":engine}))
            .await
            .get("error")
            .is_some()
    );
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("providers/")
    );
    register_peer(&agents, engine, "replay", true);
    let page=peer.agents(&db,"providers.set",json!({"engine":engine,"config":{"providerId":"gateway","apiType":"openai","baseUrl":"https://second.example"}})).await;
    assert_eq!(page["result"]["restartRequired"], false);
    register_peer(&agents, engine, "minimal", true);
    assert!(
        peer.agents(&db, "agent.inspect", json!({"engine":engine}))
            .await
            .get("error")
            .is_some()
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn authentication_elicitation_is_bound_to_the_current_rpc_and_consumed_once() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let engine = "acp-custom";
    register_peer(&dir, engine, "interactive", true);
    let mut peer = Peer::new(root.path());
    let method = "agent.authElicitation";
    for cancel in [true, false] {
        let attempt = uuid::Uuid::new_v4().to_string();
        let poll = json!({"engine":engine,"input":{"attemptId":attempt}});
        peer.send(json!({"id":1,"method":"agent.authenticate","params":{"engine":engine,"methodId":"browser","attemptId":attempt}})).await;
        for mode in ["url", "form"] {
            let question = timeout(Duration::from_secs(5), async {
                loop {
                    let frame = peer.agents(&db, method, poll.clone()).await;
                    if frame["result"][0]["mode"] == mode {
                        assert_eq!(frame["result"].as_array().unwrap().len(), 1);
                        break frame["result"][0].clone();
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(question["taskId"], engine);
            assert_eq!(question["turnId"], attempt);
            assert_eq!(question["status"], "pending");
            assert_eq!(question["serverName"], "fixture");
            assert!(!question.to_string().contains("private"));
            let answer = |content: Value| json!({"engine":engine,"input":{"attemptId":attempt,"requestId":question["requestId"],"resolution":{"action":"accept","content":content}}});
            if mode == "url" {
                assert_eq!(question["url"], "https://login.example.org/");
                let mut other = answer(json!({}));
                other["input"]["attemptId"] = json!(uuid::Uuid::new_v4().to_string());
                assert!(peer.agents(&db, method, other).await.get("error").is_some());
                assert!(
                    peer.agents(&db, method, answer(json!({"bad":true})))
                        .await
                        .get("error")
                        .is_some()
                );
                let opened = peer.agents(&db, method, answer(json!({}))).await;
                assert_eq!(opened["result"][0]["externalStatus"], "opened");
                assert!(
                    peer.agents(&db, method, answer(json!({})))
                        .await
                        .get("error")
                        .is_some()
                );
            } else {
                assert_eq!(question["formTitle"], "Verify");
                assert_eq!(question["fields"][0]["required"], true);
                for invalid in [
                    json!({}),
                    json!({"pin":"abcd"}),
                    json!({"pin":"1234","extra":true}),
                ] {
                    assert!(
                        peer.agents(&db, method, answer(invalid))
                            .await
                            .get("error")
                            .is_some()
                    );
                }
                if cancel {
                    peer.send(json!({"cancelId":1})).await
                } else {
                    assert_eq!(
                        peer.agents(&db, method, answer(json!({"pin":"1234"})))
                            .await["result"],
                        json!([])
                    );
                }
                loop {
                    let frame = peer.read().await;
                    if frame.get("catalogId").is_some() {
                        peer.send(db.acp_response(frame).await).await;
                        continue;
                    }
                    assert_eq!(frame["id"], 1);
                    assert_eq!(frame.get("error").is_some(), cancel, "{frame}");
                    break;
                }
                assert_eq!(
                    peer.agents(&db, method, poll.clone()).await["result"],
                    json!([])
                );
                assert!(
                    peer.agents(&db, method, answer(json!({"pin":"1234"})))
                        .await
                        .get("error")
                        .is_some()
                );
            }
        }
    }
    assert_eq!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .matches("rejected duplicate")
            .count(),
        2
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn agent_can_withdraw_an_auth_question_without_ui_polling() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let engine = "acp-custom";
    register_peer(
        &root.path().join("宿主 data/agents"),
        engine,
        "withdraw",
        true,
    );
    let mut peer = Peer::new(root.path());
    let login=peer.agents(&db,"agent.authenticate",json!({"engine":engine,"methodId":"browser","attemptId":uuid::Uuid::new_v4().to_string()})).await;
    assert_eq!(login["result"], json!({}), "{login}");
    peer.finish(true).await;
}

#[tokio::test]
async fn simultaneous_auth_questions_can_be_declined_out_of_order() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let engine = "acp-custom";
    register_peer(&dir, engine, "parallel", true);
    let mut peer = Peer::new(root.path());
    let attempt = uuid::Uuid::new_v4().to_string();
    let method = "agent.authElicitation";
    peer.send(json!({"id":1,"method":"agent.authenticate","params":{"engine":engine,"methodId":"browser","attemptId":attempt}})).await;
    let questions = timeout(Duration::from_secs(5), async {
        loop {
            let response = peer
                .agents(
                    &db,
                    method,
                    json!({"engine":engine,"input":{"attemptId":attempt}}),
                )
                .await;
            if response["result"].as_array().is_some_and(|a| a.len() == 2) {
                break response["result"].clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let answer = |i: usize, action: &str| json!({"engine":engine,"input":{"attemptId":attempt,"requestId":questions[i]["requestId"],"resolution":{"action":action,"content":null}}});
    let reply = peer.agents(&db, method, answer(1, "decline")).await;
    assert_eq!(reply["result"], json!([questions[0]]));
    assert_eq!(
        peer.agents(&db, method, answer(0, "cancel")).await["result"],
        json!([])
    );
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    assert!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .contains("declined")
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn native_routes_preserve_accounts_profiles_and_unrelated_settings() {
    let (engine, key, api, config, original) = (
        "codex",
        "openai",
        "openai",
        ".codex/config.toml",
        "# keep\nprofile='work'\n[profiles.work]\nmodel_provider='mine' # selected\nmodel='keep'\n[model_providers.OpenAI]\nname='mine'\n",
    );
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data");
    register_peer(&dir.join("agents"), engine, "native", true);
    let path = root.path().join(config);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, original).unwrap();
    let auth = path.with_file_name("auth.json");
    std::fs::write(&auth, "account").unwrap();
    let mut peer = Peer::new(root.path());
    for (url, token) in [
        ("https://first.example", "private"),
        ("https://second.example", "replacement"),
    ] {
        let c = json!({"providerId":key,"apiType":api,"baseUrl":url,"headers":{"Authorization":format!("Bearer {token}")}});
        let response = peer
            .agents(&db, "providers.set", json!({"engine":engine,"config":c}))
            .await;
        assert_eq!(
            response["result"]["restartRequired"], false,
            "{engine} {response}"
        );
        assert!(!response.to_string().contains(token));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("keep") && text.contains(url));
        assert_eq!(text.contains("private"), url.contains("first"));
        assert!(text.contains(&format!("experimental_bearer_token = \"{token}\"")));
        assert!(
            text.contains("# selected")
                && text.contains("model_providers.mine")
                && !text.contains("model_providers.Codexly")
                && text.contains("name='mine'")
        );
        let page = peer
            .agents(&db, "providers.list", json!({"engine":engine}))
            .await;
        assert!(!page.to_string().contains(token));
        assert!(
            page["result"]["providers"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["providerId"] == key && p["current"]["baseUrl"] == url)
        );
        let profile = peer
            .agents(&db, "agent.inspect", json!({"engine":engine}))
            .await;
        assert!(profile["result"].get("providers").is_none(), "{engine}");
        assert_eq!(
            profile["result"]["connection"],
            json!({"source":"native","apiType":api,"baseUrl":url,"hasCredentials":true})
        );
    }
    let result = peer
        .agents(
            &db,
            "providers.disable",
            json!({"engine":engine,"providerId":key}),
        )
        .await;
    assert!(result.get("result").is_some(), "{result}");
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("keep") && !text.contains("second.example") && !text.contains("private"));
    assert_eq!(std::fs::read_to_string(auth).unwrap(), "account");
    assert!(!dir.join(format!("settings/{engine}.json")).exists());
    peer.finish(true).await;
}

#[tokio::test]
async fn native_provider_rejects_concurrent_changes_and_invalid_files() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "codex", "native", true);
    let path = root.path().join(".codex/config.toml");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex","config":{"providerId":"openai","apiType":"openai","baseUrl":"https://second.example","headers":{"Authorization":"Bearer replacement"}}});
    peer.send(json!({"id":8,"method":"providers.set","params":params}))
        .await;
    let read = peer.read().await;
    assert!(
        read["payload"]["key"]
            .as_str()
            .unwrap()
            .starts_with("native-config:")
    );
    std::fs::write(&path, "model = 'changed'").unwrap();
    peer.send(db.acp_response(read).await).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert!(frame.get("error").is_some());
            break;
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "model = 'changed'");
    for previous in ["{", "profile = 1", "model_provider = 2"] {
        std::fs::write(&path, previous).unwrap();
        let reply = peer.agents(&db, "providers.set", params.clone()).await;
        assert_eq!(reply, json!({"id":7,"error":"ACP_HOST_REQUEST_FAILED"}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), previous);
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn settings_options_reads_do_not_create_sessions_or_mask_agent_errors() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let params = json!({"engine":"acp-custom"});
    register_peer(&dir, "acp-custom", "settings-options", true);
    let mut peer = Peer::new(root.path());
    let snapshot = peer
        .agents(&db, "settings.snapshot.refresh", params.clone())
        .await;
    let page = peer.agents(&db, "settings.read", params.clone()).await;
    assert_eq!(
        page["result"]["configOptions"][1]["currentValue"], "a",
        "{page}"
    );
    assert_eq!(snapshot["result"]["defaults"], page["result"]);
    let models = peer.agents(&db, "agent.models", params.clone()).await;
    assert_eq!(models["result"]["data"][0]["isDefault"], true);
    assert_eq!(
        db.call("acp.session.background.list", params.clone())
            .await
            .unwrap(),
        json!([])
    );
    let mut request = start(root.path(), 1, "temporary");
    request["method"] = json!("settings.preview");
    request["params"] = json!({"engine":"acp-custom","values":{}});
    peer.send(request.clone()).await;
    let preview = peer.read().await;
    assert_eq!(
        preview["result"]["values"],
        json!({"pick":"a","effort":"low","flag":false}),
        "{preview}"
    );
    register_peer(&dir, "acp-custom", "settings-options-error", true);
    let failed = peer.agents(&db, "settings.read", params.clone()).await;
    assert!(failed["error"].is_string() && !failed.to_string().contains("private"));
    assert!(
        !std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .contains("session/new")
    );
    register_peer(&dir, "acp-custom", "settings-options", true);
    request["params"]["includeCommands"] = json!(true);
    peer.send(request).await;
    let frame = peer.read().await;
    assert_eq!(frame["operation"], "acp.session.background");
    peer.send(db.acp_response(frame).await).await;
    assert_eq!(
        peer.read().await["result"]["availableCommands"][0]["name"],
        "review"
    );
    let write = json!({"engine":"acp-custom","values":{"pick":"b","effort":"high"}});
    let saved = peer.agents(&db, "settings.write", write.clone()).await;
    assert_eq!(saved["result"]["defaults"], write["values"], "{saved}");
    let read = peer.agents(&db, "settings.read", params).await;
    assert_eq!(read["result"]["configOptions"][0]["currentValue"], "high");
    peer.finish(true).await;
}

#[tokio::test]
async fn snapshot_cold_read_refresh_restart_and_invalidation() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    let engine = "acp-custom";
    register_peer(&dir, engine, "settings", true);
    let params = json!({"engine":engine});
    let mut peer = Peer::new(root.path());
    let read = "settings.snapshot.read";
    let cold = peer.agents(&db, read, params.clone()).await;
    assert_eq!(cold.get("result"), Some(&Value::Null), "{cold}");
    assert!(!dir.join("methods").exists());
    let page = peer
        .agents(&db, "settings.snapshot.refresh", params.clone())
        .await;
    assert_eq!(
        page["result"]["profile"]["authStatus"]["label"], "current",
        "{page}"
    );
    assert!(page["result"]["defaults"]["configOptions"].is_array());
    peer.finish(true).await;
    let cache = base.join("settings-cache/acp-custom.json");
    let content = std::fs::read_to_string(&cache).unwrap();
    assert!(!content.contains("private"));
    let mut peer = Peer::new(root.path());
    assert_eq!(
        peer.agents(&db, read, params.clone()).await["result"],
        page["result"]
    );
    // 首次配置后还没有独立的模型缓存，重启进入聊天也应沿用同一份默认选项。
    let menu = peer
        .agents(&db, "settings.cache.read", params.clone())
        .await;
    assert_eq!(
        menu["result"]["configOptions"],
        page["result"]["defaults"]["configOptions"]
    );
    assert!(menu["result"].get("profile").is_none());
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\nauth/status\nsession/new\nsession/close\n"
    );
    for damaged in ["{}".to_string(), content.replace("current\"", "changed\"")] {
        std::fs::write(&cache, damaged).unwrap();
        assert_eq!(
            peer.agents(&db, read, params.clone()).await.get("result"),
            Some(&Value::Null)
        );
    }
    std::fs::write(&cache, content).unwrap();
    std::fs::create_dir_all(base.join("settings")).unwrap();
    std::fs::write(
        base.join("settings/acp-custom.json"),
        r#"{"version":1,"configured":true,"values":{"pick":"b"}}"#,
    )
    .unwrap();
    assert!(peer.agents(&db, read, params).await["result"].is_null());
    peer.finish(true).await;
}

#[tokio::test]
async fn snapshot_shared_refresh_keeps_other_reader_and_preserves_cache_on_failure() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    let engine = "acp-custom";
    register_peer(&dir, engine, "settings", true);
    let mut peer = Peer::new(root.path());
    let request =
        |id| json!({"id":id,"method":"settings.snapshot.refresh","params":{"engine":engine}});
    peer.send(request(1)).await;
    let background = peer.read().await;
    assert_eq!(background["operation"], "acp.session.background");
    peer.send(request(2)).await;
    peer.send(json!({"cancelId":1})).await;
    peer.send(db.acp_response(background).await).await;
    for op in [
        "acp.storage.read",
        "acp.storage.claim",
        "acp.storage.release",
    ] {
        let frame = peer.read().await;
        assert_eq!(frame["operation"], op, "{frame}");
        assert_eq!(frame["payload"]["key"], "acp-settings-snapshot:acp-custom");
        peer.send(db.acp_response(frame).await).await;
    }
    for _ in 0..2 {
        let frame = peer.read().await;
        if frame["id"] == 1 {
            assert!(frame["error"].is_string());
        } else {
            assert_eq!(frame["id"], 2);
            assert_eq!(frame["result"]["profile"]["engine"], engine);
        }
    }
    let file = base.join("settings-cache/acp-custom.json");
    let original = std::fs::read(&file).unwrap();
    peer.send(request(3)).await;
    let background = peer.read().await;
    assert_eq!(background["operation"], "acp.session.background");
    peer.send(json!({"catalogId":background["catalogId"],"error":"private"}))
        .await;
    assert_eq!(
        peer.read().await,
        json!({"id":3,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    assert_eq!(std::fs::read(&file).unwrap(), original);
    peer.send(request(4)).await;
    let background = peer.read().await;
    assert_eq!(background["operation"], "acp.session.background");
    peer.send(json!({"cancelId":4})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":4,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    assert_eq!(std::fs::read(&file).unwrap(), original);
    peer.finish(true).await;
}

#[tokio::test]
async fn snapshot_codex_reads_the_current_native_api_after_external_edits_without_launching() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let agents = root.path().join("宿主 data/agents");
    register_peer(&agents, "codex", "settings", true);
    let home = root.path().join(".codex");
    std::fs::create_dir_all(&home).unwrap();
    let path = home.join("config.toml");
    let config = r#"profile = "work"
[profiles.work]
model_provider = "gateway"
[model_providers.gateway]
base_url = "https://old.example/v1"
experimental_bearer_token = "private"
"#;
    std::fs::write(&path, config).unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex"});
    let read = "settings.snapshot.read";
    let previous = peer
        .agents(&db, "settings.snapshot.refresh", params.clone())
        .await;
    assert!(previous["result"]["defaults"].is_object(), "{previous}");
    assert_eq!(peer.agents(&db, read, params.clone()).await, previous);
    let methods = std::fs::read(agents.join("methods")).unwrap();

    let edited = config.replace("old.example", "replacement.example");
    std::fs::write(&path, &edited).unwrap();
    let page = peer.agents(&db, read, params.clone()).await;
    assert_eq!(
        page["result"],
        json!({"profile":{
            "engine":"codex","protocolVersion":1,"authMethods":[],
            "connection":{"source":"native","apiType":"openai","baseUrl":"https://replacement.example/v1","hasCredentials":true}
        }})
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), edited);
    for invalid in [
        "",
        "profile = [",
        "openai_base_url='https://example.com/?key=private'",
    ] {
        std::fs::write(&path, invalid).unwrap();
        assert_eq!(
            peer.agents(&db, read, params.clone()).await.get("result"),
            Some(&Value::Null)
        );
    }
    assert_eq!(std::fs::read(agents.join("methods")).unwrap(), methods);
    peer.finish(true).await;
}

#[tokio::test]
async fn codex_missing_gateway_key_hides_models_even_with_a_signed_in_account() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let agents = root.path().join("宿主 data/agents");
    register_peer(&agents, "codex", "settings", true);
    let home = root.path().join(".codex");
    std::fs::create_dir_all(&home).unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex"});
    for credential in [
        "",
        "experimental_bearer_token='  '",
        "http_headers={Authorization='Bearer '}",
    ] {
        std::fs::write(home.join("config.toml"), format!(
            "model_provider='gateway'\n[model_providers.gateway]\nbase_url='https://gateway.example'\n{credential}"
        )).unwrap();
        for method in ["settings.snapshot.refresh", "settings.snapshot.read"] {
            let page = peer.agents(&db, method, params.clone()).await;
            let profile = &page["result"]["profile"];
            assert_eq!(profile["connection"]["baseUrl"], "https://gateway.example");
            assert_eq!(profile["connection"]["hasCredentials"], false, "{page}");
            assert!(page["result"].get("defaults").is_none(), "{page}");
        }
        for method in ["settings.cache.read", "settings.cache.refresh"] {
            assert_eq!(
                peer.agents(&db, method, params.clone()).await.get("result"),
                Some(&Value::Null)
            );
        }
    }
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("model/list")
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn snapshot_rechecks_native_files_after_probe_and_inside_storage_lock() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    let mut record = register_peer(&dir, "codex", "snapshot-edit", true);
    let home = root.path().join("isolated");
    std::fs::create_dir(&home).unwrap();
    record["env"] = json!({"CODEX_HOME":home});
    std::fs::write(dir.join("codex.json"), record.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    for id in 1..=2 {
        peer.send(
            json!({"id":id,"method":"settings.snapshot.refresh","params":{"engine":"codex"}}),
        )
        .await;
        let mut locked = false;
        loop {
            let frame = peer.read().await;
            if frame["catalogId"].is_number() {
                if frame["operation"] == "acp.storage.claim" {
                    assert_eq!(id, 2);
                    locked = true;
                    std::fs::write(home.join("config.toml"), "# edited").unwrap();
                }
                peer.send(db.acp_response(frame).await).await;
            } else if id == 1 {
                assert!(frame["error"].is_string(), "{frame}");
                break;
            } else {
                assert!(locked);
                assert_eq!(frame["result"]["profile"]["engine"], "codex");
                break;
            }
        }
        assert!(!base.join("settings-cache/codex.json").exists());
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn snapshot_codex_model_failure_keeps_identity_without_caching_incomplete_defaults() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    register_peer(&base.join("agents"), "codex", "settings-no-models", true);
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex"});
    let page = peer
        .agents(&db, "settings.snapshot.refresh", params.clone())
        .await;
    assert_eq!(
        page["result"]["profile"]["authStatus"]["label"], "ChatGPT",
        "{page}"
    );
    assert!(page["result"].get("defaults").is_none());
    assert!(!base.join("settings-cache/codex.json").exists());
    assert!(peer.agents(&db, "settings.read", params).await["error"].is_string());
    peer.finish(true).await;
}

#[tokio::test]
async fn snapshot_without_connection_does_not_open_a_session() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "acp-custom", "push", true);
    let mut peer = Peer::new(root.path());
    let page = peer
        .agents(
            &db,
            "settings.snapshot.refresh",
            json!({"engine":"acp-custom"}),
        )
        .await;
    assert_eq!(
        page["result"]["profile"]["authStatus"]["kind"], "none",
        "{page}"
    );
    assert!(page["result"].get("defaults").is_none());
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\nauth/status\n"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn snapshot_keeps_defaults_when_session_close_fails() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "acp-custom", "settings-fail", true);
    let mut peer = Peer::new(root.path());
    let page = peer
        .agents(
            &db,
            "settings.snapshot.refresh",
            json!({"engine":"acp-custom"}),
        )
        .await;
    assert!(
        page["result"]["defaults"]["configOptions"].is_array(),
        "{page}"
    );
    assert!(!page.to_string().contains("private"));
    peer.finish(true).await;
}

#[tokio::test]
async fn preview_reconciles_draft_in_trusted_workspace_without_saving() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    register_peer(&dir, "acp-custom", "settings-preview", true);
    let mut peer = Peer::new(root.path());
    let mut request = start(root.path(), 1, "temporary");
    request["method"] = json!("settings.preview");
    request["params"] = json!({"engine":"acp-custom","values":{"pick":"b","obsolete":true},"change":{"configId":"effort","value":"high"},"includeCommands":true});
    for extra in [
        json!({"workspacePath":root.path()}),
        json!({"change":{"configId":"pick","value":"a","extra":true}}),
        json!({"includeCommands":1}),
    ] {
        let mut bad = request.clone();
        bad["params"]
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        peer.send(bad).await;
        assert!(peer.read().await["error"].is_string());
    }
    assert!(!dir.join("methods").exists());
    peer.send(request.clone()).await;
    let frame = peer.read().await;
    assert_eq!(frame["operation"], "acp.session.background", "{frame}");
    peer.send(db.acp_response(frame).await).await;
    let page = peer.read().await;
    assert_eq!(
        page["result"]["values"],
        json!({"pick":"b","effort":"high","flag":false}),
        "{page}"
    );
    assert_eq!(
        page["result"]["availableCommands"],
        json!([{"name":"review","description":"test","input":{"hint":"file"}}])
    );
    assert_eq!(
        Path::new(
            std::fs::read_to_string(dir.join("methods.cwd"))
                .unwrap()
                .trim()
        )
        .canonicalize()
        .unwrap(),
        root.path().canonicalize().unwrap()
    );
    request["params"] = json!({"engine":"acp-custom","values":{"effort":"high"}});
    peer.send(request).await;
    let frame = peer.read().await;
    peer.send(db.acp_response(frame).await).await;
    assert!(peer.read().await["error"].is_string());
    assert_eq!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .matches("session/close")
            .count(),
        2
    );
    assert!(!base.join("settings/acp-custom.json").exists());
    peer.finish(true).await;
}

#[tokio::test]
async fn chat_menu_can_use_bound_settings_before_preview_finishes() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    register_peer(&base.join("agents"), "codex", "settings", true);
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex"});
    let page = peer
        .agents(&db, "settings.snapshot.refresh", params.clone())
        .await;
    let menu = peer
        .agents(&db, "settings.cache.read", params.clone())
        .await;
    assert_eq!(menu["result"]["values"]["model"], "alpha", "{menu}");
    assert_eq!(
        menu["result"]["configOptions"],
        page["result"]["defaults"]["configOptions"]
    );
    std::fs::create_dir_all(root.path().join(".codex")).unwrap();
    std::fs::write(root.path().join(".codex/config.toml"), "# changed").unwrap();
    assert_eq!(
        peer.agents(&db, "settings.cache.read", params).await["result"],
        Value::Null
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn preview_cache_scopes_model_options_and_falls_back_after_failure() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    register_peer(&dir, "acp-custom", "settings-preview", true);
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"acp-custom"});
    let cold = peer
        .agents(&db, "settings.cache.read", params.clone())
        .await;
    assert_eq!(cold.get("result"), Some(&Value::Null), "{cold}");
    assert!(!dir.join("methods").exists());
    let page = peer
        .agents(&db, "settings.cache.refresh", params.clone())
        .await;
    let result = &page["result"];
    assert_eq!(result["modelOptions"][0]["modelId"], "a", "{page}");
    assert_eq!(
        result["modelOptions"][0]["configOptions"],
        json!([result["configOptions"][0]])
    );
    assert_eq!(result["availableCommands"][0]["name"], "review");
    assert_eq!(result["values"]["flag"], false);
    assert_eq!(
        Path::new(
            std::fs::read_to_string(dir.join("methods.cwd"))
                .unwrap()
                .trim()
        )
        .canonicalize()
        .unwrap(),
        base.join("config-cache/workspace").canonicalize().unwrap()
    );
    peer.finish(true).await;
    let mut peer = Peer::new(root.path());
    assert_eq!(
        peer.agents(&db, "settings.cache.read", params.clone())
            .await["result"],
        *result
    );
    peer.send(json!({"id":1,"method":"settings.cache.refresh","params":params}))
        .await;
    let frame = peer.read().await;
    assert_eq!(frame["operation"], "acp.session.background");
    peer.send(json!({"catalogId":frame["catalogId"],"error":"private"}))
        .await;
    assert_eq!(peer.read().await["result"], *result);
    assert_eq!(
        peer.agents(&db, "settings.snapshot.read", params)
            .await
            .get("result"),
        Some(&Value::Null)
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn preview_cache_yields_to_foreground_and_ignores_late_replies() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    register_peer(&dir, "acp-example", "settings-preview", true);
    let mut peer = Peer::new(root.path());
    let refresh =
        |id| json!({"id":id,"method":"settings.cache.refresh","params":{"engine":"acp-example"}});
    peer.send(refresh(1)).await;
    let late = peer.read().await;
    assert_eq!(late["operation"], "acp.session.background");
    peer.send(refresh(2)).await;
    peer.send(start(root.path(), 3, "temporary")).await;
    let mut put = Value::Null;
    let mut ids = Vec::new();
    for _ in 0..3 {
        let frame = peer.read().await;
        if frame["operation"] == "task.put" {
            put = frame;
        } else {
            assert_eq!(frame.get("result"), Some(&Value::Null), "{frame}");
            ids.push(frame["id"].as_i64().unwrap());
        }
    }
    ids.sort();
    assert_eq!(ids, [1, 2]);
    peer.send(db.acp_response(late).await).await;
    peer.send(refresh(4)).await;
    assert_eq!(peer.read().await, json!({"id":4,"result":null}));
    peer.send(db.acp_response(put).await).await;
    assert_eq!(peer.read().await["result"]["engine"], "acp-example");
    assert!(!base.join("config-cache/acp-example.json").exists());
    assert_eq!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .matches("initialize")
            .count(),
        1
    );
    let page = peer
        .agents(
            &db,
            "settings.cache.refresh",
            json!({"engine":"acp-example"}),
        )
        .await;
    assert_eq!(page["result"]["values"]["pick"], "a", "{page}");
    peer.finish(true).await;
}

fn model_adapter(root: &Path) -> std::path::PathBuf {
    let dir = root.join("宿主 data/agents");
    let engine = "acp-codefree-o";
    let mut record = register_peer(&dir, engine, "unused", true);
    let entry = dir.join("@bryanhu/codefree-o-acp/dist/cli.js");
    std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
    std::fs::write(&entry,r#"
const fs=require("node:fs"),log=process.env.LOG;
const note=m=>fs.appendFileSync(log,m+"\n");
if(process.argv[2]==="models"){
  note("models");
  process.stdout.write(fs.readFileSync(log+".models"));
}else{
  let model="old/team/base",fresh=false,sequence=0;
  const options=()=>[{id:"model",name:"Model",type:"select",category:"model",currentValue:model,
    options:["old/team/base","new/team/base","new/other",...(fresh?["new/latest"]:[])].map(value=>({value,name:value}))}];
  require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const {id,method,params}=JSON.parse(line);
    note(method);
    const send=result=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    if(method==="initialize"){
      fs.appendFileSync(log+".launch",process.cwd()+"\n");
      send({protocolVersion:1,agentInfo:{name:"CodeFree O",version:process.env.ADAPTER_VERSION??"0.1.7"},agentCapabilities:{sessionCapabilities:{resume:{},close:{},additionalDirectories:{}}},_meta:{"codexly.dev/codefree":1,"codexly.dev/signedIn":true,"codexly.dev/cliVersion":"1.13.0"}});
    }else if(method==="session/new" || method==="session/resume"){
      model="old/team/base";
      const sessionId=params.sessionId??(process.env.ADAPTER_VERSION?"hidden-"+process.pid+"-"+(++sequence):"hidden");
      if(!process.env.ADAPTER_VERSION && sessionId!=="hidden")process.exit(2);
      send({...(method==="session/new"?{sessionId}:{}),configOptions:options()});
    }
    else if(method==="_codefree/refreshModel"){
      if(params.id!=="hidden")process.exit(2);
      if(params.model==="new/bad")return send([{id:"model",type:"select",currentValue:"new/bad"}]);
      if(params.model!=="new/latest")return send(null);
      fresh=true;send(options());
    }else if(method==="session/set_config_option"){
      if((!process.env.ADAPTER_VERSION && params.sessionId!=="hidden")||params.configId!=="model"||!options()[0].options.some(o=>o.value===params.value))process.exit(3);
      model=params.value;send({configOptions:options()});
    }else if(method==="session/close")send({});
    else process.exit(4);
  });
}
"#).unwrap();
    record["args"] = json!([entry]);
    record["env"] = json!({"LOG":dir.join("log"),"OPENCODE_CONFIG_DIR":"local"});
    std::fs::write(dir.join("acp-codefree-o.json"), record.to_string()).unwrap();
    let account = root.join(".codefree-o/.local/share");
    std::fs::create_dir_all(&account).unwrap();
    std::fs::write(account.join("codefree.json"), "{}").unwrap();
    std::fs::create_dir_all(root.join("local")).unwrap();
    dir
}

async fn model_preview(peer: &mut Peer, db: &LocalCatalog, root: &Path, params: Value) -> Value {
    let mut request = start(root, 1, "temporary");
    request["method"] = json!("settings.preview");
    request["params"] = params;
    request["params"]["engine"] = json!("acp-codefree-o");
    peer.send(request).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            return frame;
        }
        assert_eq!(frame["operation"], "acp.session.background", "{frame}");
        peer.send(db.acp_response(frame).await).await;
    }
}

#[tokio::test]
async fn codefree_models_catalog_skips_session_filters_output_and_rechecks_binding() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = model_adapter(root);
    let saved = dir.parent().unwrap().join("settings/acp-codefree-o.json");
    std::fs::create_dir_all(saved.parent().unwrap()).unwrap();
    std::fs::write(
        &saved,
        r#"{"version":1,"configured":true,"values":{"model":"new/team/base"}}"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("log.models"),
        "banner\nnew/team/base\r\nnew/team/base\nhttps://private\nnew/other\n",
    )
    .unwrap();
    let mut peer = Peer::new(root);
    for _ in 0..2 {
        let frame = model_preview(&mut peer, &db, root, json!({"values":{}})).await;
        assert_eq!(
            frame["result"]["values"],
            json!({"model":"new/team/base"}),
            "{frame}"
        );
        assert_eq!(
            frame["result"]["configOptions"][0]["options"],
            json!([{"name":"team/base","value":"new/team/base"},{"name":"other","value":"new/other"}])
        );
    }
    assert_eq!(
        std::fs::read_to_string(dir.join("log")).unwrap(),
        "models\n"
    );
    std::fs::write(
        &saved,
        r#"{"version":1,"configured":true,"values":{"model":"gone/model"}}"#,
    )
    .unwrap();
    let page = model_preview(&mut peer, &db, root, json!({"values":{}})).await;
    assert_eq!(page["result"]["values"], json!({}));
    assert_eq!(page["result"]["configOptions"][0]["currentValue"], "");
    assert_eq!(
        std::fs::read_to_string(dir.join("log")).unwrap(),
        "models\nmodels\n"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn codefree_models_native_route_fallback_and_explicit_refresh_use_original_session() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = model_adapter(root);
    std::fs::write(dir.join("log.models"), "not a catalog").unwrap();
    let config = root.join("local/opencode.jsonc");
    std::fs::write(&config, "{ // selected\n model: 'new/team/base', }").unwrap();
    let mut peer = Peer::new(root);
    let page = model_preview(&mut peer, &db, root, json!({"values":{}})).await;
    assert_eq!(page["result"]["values"]["model"], "new/team/base", "{page}");
    assert_eq!(page["result"]["availableCommands"], json!([]));
    let page = model_preview(
        &mut peer,
        &db,
        root,
        json!({"values":{"model":"new/latest"}}),
    )
    .await;
    assert_eq!(page["result"]["values"]["model"], "new/latest", "{page}");
    for model in ["new/bad", "new/gone"] {
        let failed = model_preview(
            &mut peer,
            &db,
            root,
            json!({"values":{},"change":{"configId":"model","value":model}}),
        )
        .await;
        assert_eq!(failed["error"], "ACP_HOST_REQUEST_FAILED", "{failed}");
    }
    let log = std::fs::read_to_string(dir.join("log")).unwrap();
    assert_eq!(log.matches("_codefree/refreshModel").count(), 3);
    assert_eq!(log.matches("session/new").count(), 4);
    assert_eq!(log.matches("session/close").count(), 4);
    std::fs::write(&config, "{invalid").unwrap();
    let failed = model_preview(
        &mut peer,
        &db,
        root,
        json!({"values":{"model":"new/other"}}),
    )
    .await;
    assert!(failed["error"].is_string());
    assert_eq!(std::fs::read_to_string(dir.join("log")).unwrap(), log);
    assert!(
        !dir.parent()
            .unwrap()
            .join("settings/acp-codefree-o.json")
            .exists()
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn codefree_models_startup_binds_relative_configs_to_probe_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = model_adapter(root);
    let base = dir.parent().unwrap();
    let config = base.join("config-cache/workspace/local/opencode.jsonc");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, "{ model:'new/team/base', }").unwrap();
    let settings = base.join("settings/acp-codefree-o.json");
    std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
    let saved = r#"{"version":1,"configured":true,"values":{"model":"new/other"}}"#;
    std::fs::write(&settings, saved).unwrap();
    let mut peer = Peer::new(root);
    let params = json!({"engine":"acp-codefree-o"});
    let page = peer
        .agents(&db, "settings.cache.refresh", params.clone())
        .await;
    assert_eq!(page["result"]["values"]["model"], "new/other", "{page}");
    assert_eq!(
        peer.agents(&db, "settings.cache.read", params.clone())
            .await["result"],
        page["result"]
    );
    std::fs::write(&config, "{model:'old/team/base'}").unwrap();
    let miss = peer
        .agents(&db, "settings.cache.read", params.clone())
        .await;
    assert_eq!(miss.get("result"), Some(&Value::Null));
    let page = peer.agents(&db, "settings.cache.refresh", params).await;
    assert_eq!(page["result"]["values"]["model"], "old/team/base", "{page}");
    assert_eq!(std::fs::read_to_string(settings).unwrap(), saved);
    peer.finish(true).await;
}

#[tokio::test]
async fn cancelled_codefree_preview_allows_the_adapter_to_stop_its_server() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let dir = model_adapter(root);
    // 已安装的适配器可能独立启动 serve。取消配置预取后必须先交付 EOF，让它回收原生服务。
    std::fs::write(
        dir.join("@bryanhu/codefree-o-acp/dist/cli.js"),
        r#"
const fs = require("node:fs");
process.stdin.once("end", () => fs.writeFileSync(process.env.LOG, "closed"));
process.stdin.resume();
fs.writeFileSync(process.env.LOG, "ready");
"#,
    )
    .unwrap();
    let mut peer = Peer::new(root);
    peer.send(
        json!({"id":1,"method":"settings.cache.refresh","params":{"engine":"acp-codefree-o"}}),
    )
    .await;
    let marker = dir.join("log");
    timeout(Duration::from_secs(5), async {
        while !marker.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.send(json!({"cancelId":1})).await;
    peer.finish(true).await;
    assert_eq!(std::fs::read_to_string(marker).unwrap(), "closed");
}

#[tokio::test]
async fn codefree_preview_reports_auth_required_without_starting_login() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-codefree-o", "codefree-out", true);
    let mut peer = Peer::new(root);
    let mut request = start(root, 1, "temporary");
    request["method"] = json!("settings.preview");
    request["params"] = json!({"engine":"acp-codefree-o","values":{},"includeCommands":true});
    peer.send(request.clone()).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_AUTH_REQUIRED"})
    );
    assert!(!agents.join("methods").exists());
    let account = root.join(".codefree-o/.local/share");
    std::fs::create_dir_all(&account).unwrap();
    std::fs::write(account.join("codefree.json"), "{}").unwrap();
    peer.send(request).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_AUTH_REQUIRED"})
    );
    peer.finish(true).await;
    assert_eq!(
        std::fs::read_to_string(agents.join("methods")).unwrap(),
        "initialize\n"
    );
}

#[tokio::test]
async fn codefree_models_catalog_does_not_wait_for_full_preview() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = model_adapter(root);
    std::fs::write(dir.join("log.models"), "new/catalog").unwrap();
    let mut peer = Peer::new(root);
    let mut request = start(root, 2, "temporary");
    request["method"] = json!("settings.preview");
    request["params"] = json!({"engine":"acp-codefree-o","values":{},"includeCommands":true});
    peer.send(request).await;
    let background = peer.read().await;
    assert_eq!(background["operation"], "acp.session.background");
    let page = model_preview(&mut peer, &db, root, json!({"values":{}})).await;
    assert_eq!(
        page["result"]["configOptions"][0]["options"][0]["value"],
        "new/catalog"
    );
    peer.send(db.acp_response(background).await).await;
    let full = peer.read().await;
    assert_eq!(full["result"]["values"]["model"], "old/team/base");
    let again = model_preview(
        &mut peer,
        &db,
        root,
        json!({"values":{},"includeCommands":true}),
    )
    .await;
    assert_eq!(again["result"], full["result"]);
    assert_eq!(
        std::fs::read_to_string(dir.join("log"))
            .unwrap()
            .matches("session/new")
            .count(),
        1
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn codefree_models_missing_account_and_unmarked_wrapper_never_use_private_methods() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = root.join("宿主 data/agents");
    register_peer(&dir, "acp-codefree-o", "settings-preview", true);
    let mut peer = Peer::new(root);
    let failed = model_preview(&mut peer, &db, root, json!({"values":{}})).await;
    assert_eq!(failed["error"], "ACP_AUTH_REQUIRED");
    let import = peer
        .agents(&db, "catalog.import", json!({"engine":"acp-codefree-o"}))
        .await;
    assert_eq!(import["error"], "ACP_HOST_REQUEST_FAILED");
    assert!(!dir.join("methods").exists());
    let account = root.join(".codefree-o/.local/share");
    std::fs::create_dir_all(&account).unwrap();
    std::fs::write(account.join("codefree.json"), "{}").unwrap();
    let page = model_preview(&mut peer, &db, root, json!({"values":{}})).await;
    assert_eq!(
        page["result"]["availableCommands"][0]["name"], "review",
        "{page}"
    );
    let failed = model_preview(&mut peer, &db, root, json!({"values":{"pick":"missing"}})).await;
    assert!(failed["error"].is_string());
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\nsession/new\nsession/close\n".repeat(2)
    );
    peer.finish(true).await;
}

fn history_pages(dir: &Path, pages: Value) {
    std::fs::write(dir.join("methods.pages"), pages.to_string()).unwrap();
}

#[tokio::test]
async fn history_settings_imports_once_and_explicit_scan_preserves_user_state() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let engine = "acp-custom";
    register_peer(&dir, engine, "settings-history", true);
    let cwd = root.path().canonicalize().unwrap();
    db.call(
        "project.register",
        json!({"id":"p","path":cwd,"name":"项目","createdAt":"2026-01-01"}),
    )
    .await
    .unwrap();
    let old = json!({"id":"old","provider":engine,"sessionId":"existing","projectId":"p","cwd":cwd,"title":"用户名称","updatedAt":10.5,"pinned":true,"archived":true,"status":"idle"});
    db.call("task.put", old.clone()).await.unwrap();
    // 同一个原生会话跨批次、跨分页重复出现，也只能导入一次。
    let mut rest = vec![json!({"sessionId":"new","cwd":cwd,"title":"重复"}); 257];
    rest.push(json!({"sessionId":"offline","cwd":cwd.join("missing"),"updatedAt":"invalid"}));
    history_pages(
        &dir,
        json!({
            "first":{"sessions":[{"sessionId":"existing","cwd":cwd,"title":"旧标题"},{"sessionId":"hidden-session","cwd":cwd},{"sessionId":"new","cwd":cwd,"title":"新任务","updatedAt":"2026-01-02T08:00:00.125+08:00"}],"nextCursor":""},
            "":{"sessions":rest}
        }),
    );
    let params = json!({"engine":engine});
    let mut peer = Peer::new(root.path());
    for _ in 0..2 {
        let page = peer.agents(&db, "settings.read", params.clone()).await;
        assert!(page["result"]["configOptions"].is_array(), "{page}");
    }
    let rows = db.call("task.bindings", Value::Null).await.unwrap();
    let tasks = rows.as_array().unwrap();
    assert_eq!(tasks.len(), 3, "{rows}");
    assert_eq!(tasks.iter().find(|v| v["id"] == "old"), Some(&old));
    let imported = tasks.iter().find(|v| v["sessionId"] == "new").unwrap();
    assert_eq!(imported["projectId"], "p");
    assert_eq!(imported["title"], "新任务");
    assert_eq!(imported["updatedAt"], 1767312000.125_f64);
    assert_eq!(
        imported["id"],
        "acp-import-acp-custom-11507a0e2f5e69d5dfa40a62a1bd7b6ee57e6bcd85c67c9b8431b36fff21c437"
    );
    let offline = tasks.iter().find(|v| v["sessionId"] == "offline").unwrap();
    assert!(offline["projectId"].is_null());
    assert_eq!(offline["updatedAt"], 0.0_f64);
    assert_eq!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .matches("session/list")
            .count(),
        2
    );
    db.call(
        "task.patch",
        json!({"id":imported["id"],"title":"手动改名","pinned":true}),
    )
    .await
    .unwrap();
    let response = peer.agents(&db, "catalog.import", params).await;
    assert_eq!(response.get("result"), Some(&Value::Null), "{response}");
    let after = db
        .call("task.read", json!({"id":imported["id"]}))
        .await
        .unwrap();
    assert_eq!(after["title"], "手动改名");
    assert_eq!(after["pinned"], true);
    assert_eq!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .matches("session/list")
            .count(),
        4
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_bad_cursor_keeps_partial_rows_and_retries_without_saving_defaults() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    register_peer(&dir, "acp-custom", "settings-history", true);
    let item = json!({"sessionId":"one","cwd":root.path()});
    history_pages(
        &dir,
        json!({"first":{"sessions":[item],"nextCursor":"cycle"},"cycle":{"sessions":[],"nextCursor":"cycle"}}),
    );
    let mut peer = Peer::new(root.path());
    let failed = peer
        .agents(
            &db,
            "settings.write",
            json!({"engine":"acp-custom","values":{"flag":true}}),
        )
        .await;
    assert_eq!(failed["error"], "ACP_HOST_REQUEST_FAILED", "{failed}");
    assert!(!base.join("settings/acp-custom.json").exists());
    assert_eq!(
        db.call("task.bindings", Value::Null)
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );
    history_pages(
        &dir,
        json!({"first":{"sessions":[item,{"sessionId":"two","cwd":root.path()}]}}),
    );
    let page = peer
        .agents(&db, "settings.read", json!({"engine":"acp-custom"}))
        .await;
    assert!(page["result"]["configOptions"].is_array(), "{page}");
    assert_eq!(
        db.call("task.bindings", Value::Null)
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        2
    );
    peer.finish(true).await;
}

// 扣住项目目录回执，确认历史导入未完成时快照已经可用。
async fn snapshot_before_history(peer: &mut Peer, db: &LocalCatalog, params: &Value) -> Value {
    peer.send(json!({"id":1,"method":"settings.snapshot.refresh","params":params}))
        .await;
    let mut delayed = None;
    let mut received = false;
    while delayed.is_none() || !received {
        let frame = peer.read().await;
        if frame["operation"] == "project.list" {
            delayed = Some(frame);
        } else if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else {
            assert_eq!(frame["id"], 1);
            assert!(frame["result"]["defaults"].is_object(), "{frame}");
            received = true;
        }
    }
    delayed.unwrap()
}

#[tokio::test]
async fn history_snapshot_replies_while_original_connection_imports_and_retries_failed_scan() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "acp-custom", "settings-history", true);
    history_pages(
        &dir,
        json!({"first":{"sessions":[{"sessionId":"real","cwd":root.path()}]}}),
    );
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"acp-custom"});
    let delayed = snapshot_before_history(&mut peer, &db, &params).await;
    peer.send(json!({"catalogId":delayed["catalogId"],"error":"private"}))
        .await;
    let settings = peer.agents(&db, "settings.read", params).await;
    assert!(settings["result"]["defaults"].is_object(), "{settings}");
    let rows = db.call("task.bindings", Value::Null).await.unwrap();
    assert_eq!(rows[0]["sessionId"], "real");
    let calls = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(calls.matches("initialize").count(), 2);
    assert_eq!(calls.matches("session/list").count(), 1);
    peer.finish(true).await;
}

#[tokio::test]
async fn history_codefree_skips_children_and_only_hides_old_automatic_imports() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let engine = "acp-codefree-o";
    let account = root.path().join(".codefree-o/.local/share");
    std::fs::create_dir_all(&account).unwrap();
    std::fs::write(account.join("codefree.json"), "{}").unwrap();
    register_peer(&dir, engine, "settings-history", true);
    let cwd = root.path();
    for (id, session, provider) in [
        ("acp-import-acp-codefree-o-old", "old", engine),
        ("manual", "manual", engine),
        ("another", "root", "acp-other"),
    ] {
        db.call("task.put",json!({"id":id,"provider":provider,"sessionId":session,"projectId":null,"cwd":cwd,"title":"记录","updatedAt":5,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
    }
    let child = |id: &str| json!({"sessionId":id,"cwd":cwd,"_meta":{"parentID":"root"}});
    history_pages(
        &dir,
        json!({"first":{"sessions":[child("old"),child("manual"),child("new-child"),{"sessionId":"root","cwd":cwd}]}}),
    );
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":engine});
    for _ in 0..2 {
        assert_eq!(
            peer.agents(&db, "catalog.import", params.clone())
                .await
                .get("result"),
            Some(&Value::Null)
        );
    }
    assert_eq!(
        db.call("acp.session.background.list", params)
            .await
            .unwrap(),
        json!(["old"])
    );
    let rows = db.call("task.bindings", Value::Null).await.unwrap();
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert!(rows.iter().any(|t| t["id"] == "manual"));
    assert!(
        rows.iter()
            .any(|t| t["provider"] == engine && t["sessionId"] == "root")
    );
    assert!(rows.iter().any(|t| t["id"] == "another"));
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\nsession/list\n".repeat(2)
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_cancellation_rejects_late_replies_and_does_not_mark_complete() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "acp-custom", "settings-history", true);
    history_pages(
        &dir,
        json!({"first":{"sessions":[{"sessionId":"restricted","cwd":"relative"}]}}),
    );
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"acp-custom"});
    peer.send(json!({"id":1,"method":"catalog.import","params":params}))
        .await;
    let pending = peer.read().await;
    assert_eq!(pending["operation"], "project.list");
    peer.send(json!({"cancelId":1})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    peer.send(db.acp_response(pending).await).await;
    let failed = peer.agents(&db, "settings.read", params.clone()).await;
    assert_eq!(failed["error"], "ACP_HOST_REQUEST_FAILED", "{failed}");
    assert_eq!(
        db.call("task.bindings", Value::Null).await.unwrap(),
        json!([])
    );
    history_pages(
        &dir,
        json!({"first":{"sessions":[{"sessionId":"real","cwd":root.path()}]}}),
    );
    let page = peer.agents(&db, "agent.models", params).await;
    assert!(page.get("result").is_some(), "{page}");
    assert_eq!(
        db.call("task.bindings", Value::Null).await.unwrap()[0]["sessionId"],
        "real"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_import_requires_enabled_engine_and_list_capability() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let params = json!({"engine":"acp-custom"});
    register_peer(&dir, "acp-custom", "settings-history", false);
    let mut peer = Peer::new(root.path());
    let denied = peer.agents(&db, "catalog.import", params.clone()).await;
    assert!(denied["error"].is_string());
    assert!(!dir.join("methods").exists());
    register_peer(&dir, "acp-custom", "minimal", true);
    let unsupported = peer.agents(&db, "catalog.import", params).await;
    assert!(unsupported["error"].is_string());
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\n"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_snapshot_background_scan_is_shared_and_skips_settings_sessions() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "acp-custom", "settings-history", true);
    history_pages(
        &dir,
        json!({"first":{"sessions":[{"sessionId":"hidden-session","cwd":root.path()},{"sessionId":"one","cwd":root.path()}]}}),
    );
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"acp-custom"});
    let delayed = snapshot_before_history(&mut peer, &db, &params).await;
    let second = peer
        .agents(&db, "settings.snapshot.refresh", params.clone())
        .await;
    assert!(second["result"]["defaults"].is_object(), "{second}");
    peer.send(db.acp_response(delayed).await).await;
    let page = peer.agents(&db, "settings.read", params).await;
    assert!(page["result"]["configOptions"].is_array(), "{page}");
    let rows = db.call("task.bindings", Value::Null).await.unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["sessionId"], "one");
    let methods = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(methods.matches("initialize").count(), 3);
    assert_eq!(methods.matches("session/list").count(), 1);
    peer.finish(true).await;
}

async fn read_history(
    peer: &mut Peer,
    db: &LocalCatalog,
    root: &Path,
    project: &str,
    params: Value,
) -> Value {
    task_request(peer, db, root, project, "task.read", params).await
}

#[tokio::test]
async fn malformed_requests_and_unknown_tasks_do_not_report_retry_or_attachment_misses() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let mut peer = Peer::new(root);
    for (method, params) in [
        ("prompt.start", json!({"taskId":"missing","input":[]})),
        (
            "turn.steer",
            json!({"taskId":"missing","input":[], "turnId":"t"}),
        ),
        (
            "turn.steer",
            json!({"taskId":"missing","queuedSubmissionId":"q"}),
        ),
        ("turn.interrupt", json!({"taskId":"missing","turnId":"t"})),
        (
            "turn.steer",
            json!({"taskId":"missing","turnId":"t","idempotencyKey":"retry","input":{"text":"继续","files":[],"skills":[],"images":[],"textAttachments":[]}}),
        ),
        (
            "attachment.export",
            json!({"taskId":"missing","attachmentId":format!("history-{}","a".repeat(64))}),
        ),
        ("attachment.export", json!({"taskId":"missing"})),
        (
            "attachment.export",
            json!({"taskId":"missing","attachmentId":"file","maxBytes":-1}),
        ),
    ] {
        let reply = task_request(&mut peer, &db, root, "temporary", method, params).await;
        assert_eq!(
            reply["error"], "ACP_HOST_REQUEST_FAILED",
            "{method}: {reply}"
        );
    }
    peer.finish(true).await;
}

async fn task_request(
    peer: &mut Peer,
    db: &LocalCatalog,
    root: &Path,
    project: &str,
    method: &str,
    params: Value,
) -> Value {
    let mut request = start(root, 1, project);
    request["method"] = json!(method);
    let task = params["taskId"].clone();
    request["params"] = params;
    let mut published = None;
    peer.send(request).await;
    loop {
        let frame = peer.read().await;
        // 恢复响应后的配置公告可能与下一次读取交错，必须按任务核对后继续等请求回执。
        if matches!(
            method,
            "session.config.read" | "session.state.read" | "task.read"
        ) && frame["event"]["type"] == "acp.session.updated"
        {
            assert_eq!(frame["projectId"], project);
            assert_eq!(frame["event"]["taskId"], task);
            continue;
        }
        if method == "session.config.write" && frame["event"]["type"] == "acp.session.updated" {
            assert_eq!(frame["projectId"], project);
            published = Some(frame["event"]["payload"]["state"]["configOptions"].clone());
            continue;
        }
        if frame.get("catalogId").is_none() {
            if method == "session.config.write" {
                assert_eq!(
                    published.as_ref(),
                    frame.get("result"),
                    "只广播已确认的选项"
                );
            }
            return frame;
        }
        peer.send(db.acp_response(frame).await).await;
    }
}

#[tokio::test]
async fn history_legacy_page_restores_split_images_and_continuation_without_rewriting() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    db.call("task.put",json!({"id":"legacy","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"legacy","title":"历史","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let hash = |bytes: &[u8]| codexly_service::encoding::encode_lower_hex(Sha256::digest(bytes));
    let key = hash(b"legacy");
    let dir = root.join("宿主 data/history").join(&key);
    let storage = dir.join("content-attachments");
    let blobs = storage.join("blobs").join(&key);
    let refs = storage.join("references").join(&key);
    std::fs::create_dir_all(&blobs).unwrap();
    std::fs::create_dir_all(&refs).unwrap();
    let tail = "ODlh)结尾";
    let blob = hash(tail.as_bytes());
    let name = "回答续文-1.txt";
    let id = format!(
        "history-{}",
        hash(
            json!(["legacy", "text", "text/plain", name, tail.len(), blob])
                .to_string()
                .as_bytes()
        )
    );
    let part =
        json!({"id":id,"name":name,"kind":"text","mediaType":"text/plain","size":tail.len()});
    std::fs::write(blobs.join(&blob), tail).unwrap();
    std::fs::write(
        refs.join(hash(id.as_bytes())),
        json!({"schemaVersion":1,"attachment":part,"blobKey":blob}).to_string(),
    )
    .unwrap();
    let prefix = "开始[@image](data:image/gif;base64,R0lG";
    let record = "# 接续记录\n\n以下内容来自历史任务，仅供接续参考。请以本条用户消息为准。\n\n原文";
    let message =
        json!({"id":"u","type":"message","role":"user","text":prefix,"attachments":[part]});
    let mut gap = message.clone();
    gap["attachments"][0]["name"] = json!("回答续文-2.txt");
    let old = json!({"id":"acp:history:old","items":[message,gap,{"type":"message","role":"user","text":format!("继续接续记录.md\n{record}")},{"type":"message","role":"assistant","text":format!("接续记录.md\n{record}")}]});
    let local = json!({"id":"local","items":[message]});
    let mut data = format!("{old}\n{local}\n");
    for i in 0..20 {
        data += &format!("{}\n", json!({"id":i.to_string(),"items":[]}));
    }
    let generation = uuid::Uuid::new_v4().to_string();
    let path = dir.join(format!("{generation}.jsonl"));
    std::fs::write(&path, &data).unwrap();
    std::fs::write(
        dir.join("current"),
        json!({"generation":generation,"end":data.len()}).to_string(),
    )
    .unwrap();
    let mut peer = Peer::new(root);
    let first = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"legacy"}),
    )
    .await;
    assert_eq!(std::fs::read_dir(&refs).unwrap().count(), 1);
    let params = json!({"taskId":"legacy","cursor":first["result"]["turnsNextCursor"]});
    let lease = format!(
        "history-cache:{}",
        codexly_service::local_catalog::project_path(&dir.canonicalize().unwrap())
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":lease,"owner":"busy","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    let external = read_history(&mut peer, &db, root, "temporary", params.clone()).await;
    assert_eq!(external["result"]["turns"][0], old);
    assert_eq!(std::fs::read_dir(&refs).unwrap().count(), 1);
    assert_eq!(
        db.call("acp.storage.release", json!({"key":lease,"owner":"busy"}))
            .await
            .unwrap(),
        true
    );
    let page = read_history(&mut peer, &db, root, "temporary", params.clone()).await;
    let turns = &page["result"]["turns"];
    assert_eq!(turns[0]["id"], old["id"]);
    let items = &turns[0]["items"];
    assert_eq!(items[0]["text"], "开始结尾");
    assert_eq!(items[0]["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(items[1], gap);
    assert_eq!(items[2]["text"], "继续");
    assert_eq!(items[3], old["items"][3]);
    assert_eq!(turns[1], local);
    for (index, expected) in [(0, "GIF89a"), (2, record)] {
        let file = &items[index]["attachments"][0];
        let result = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "attachment.export",
            json!({"taskId":"legacy","attachmentId":file["id"]}),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(result["result"]["path"].as_str().unwrap()).unwrap(),
            expected
        );
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), data);
    let again = read_history(&mut peer, &db, root, "temporary", params.clone()).await;
    assert_eq!(again["result"]["turns"], *turns);
    assert_eq!(std::fs::read_dir(&refs).unwrap().count(), 3);
    std::fs::write(blobs.join(blob), "ODlh)坏坏").unwrap();
    let damaged = read_history(&mut peer, &db, root, "temporary", params).await;
    assert_eq!(damaged["result"]["turns"][0]["items"][0], message);
    peer.finish(true).await;
}

#[tokio::test]
async fn codex_cancel_during_shutdown_waits_for_the_old_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "codex", "resume-drain", true);
    db.call("task.put",json!({"id":"chat","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let mut req = start(root, 1, "temporary");
    req["method"] = json!("session.config.read");
    req["params"] = json!({"taskId":"chat"});
    peer.send(req).await;
    // 未订阅时读取走短连接。退订回执已到、子进程仍在退出，此时取消不能提前交还租约。
    cancel_after_marker(&mut peer, &db, &agents, "draining").await;
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
    loop {
        let frame = peer.read().await;
        if frame["event"]["type"] == "acp.session.updated" {
            continue;
        }
        if frame["operation"] == "acp.storage.release"
            && frame["payload"]["key"]
                .as_str()
                .is_some_and(|key| key.starts_with("history-cache:"))
        {
            assert!(log().contains("released"), "{}", log());
        }
        if frame.get("catalogId").is_none() {
            assert!(frame["error"].is_string(), "{frame}");
            assert!(log().contains("released"), "{}", log());
            break;
        }
        peer.send(db.acp_response(frame).await).await;
    }
    peer.finish(true).await;
}

async fn cancel_after_marker(peer: &mut Peer, db: &LocalCatalog, agents: &Path, marker: &str) {
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap_or_default();
    timeout(Duration::from_secs(5), async {
        while !log().contains(marker) {
            tokio::select! {
                _ = peer.output.fill_buf() => {
                    let frame = peer.read().await;
                    if frame["event"]["type"] == "acp.session.updated" {continue;}
                    assert!(frame["catalogId"].is_number(), "{frame}");
                    peer.send(db.acp_response(frame).await).await;
                }
                _ = tokio::time::sleep(Duration::from_millis(10)) => {}
            }
        }
    })
    .await
    .unwrap();
    peer.send(json!({"cancelId":1})).await;
}

#[tokio::test]
async fn codex_external_writer_does_not_retire_sibling_session() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "codex", "resume-busy", true);
    let mut peer = Peer::new(root);
    for id in ["sibling", "hidden-session"] {
        db.call("task.put",json!({"id":id,"provider":"codex","projectId":null,"cwd":root,"sessionId":id,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            json!({"taskId":id,"leaseId":"v"}),
        )
        .await;
    }
    for id in ["sibling", "hidden-session", "sibling"] {
        let result = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.state.read",
            json!({"taskId":id}),
        )
        .await;
        assert_eq!(
            result["result"]["configOptions"].is_array(),
            id == "sibling",
            "{result}"
        );
    }
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("thread/resume").count(), 2, "{log}");
    peer.finish(true).await;
}

#[tokio::test]
async fn chat_summary_checks_cached_session_before_allowing_writes() {
    use sha2::{Digest, Sha256};
    for (mode, expected) in [
        ("resume", "writable"),
        ("resume-fail", "unavailable"),
        ("resume-busy", "external"),
        ("resume-busy-load", "external"),
        ("resume-busy-other", "unavailable"),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        register_peer(&base.join("agents"), "codex", mode, true);
        db.call("task.put",json!({"id":"chat","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let dir = base
            .join("history")
            .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
                b"chat",
            )));
        std::fs::create_dir_all(&dir).unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        let data = format!("{}\n", json!({"id":"turn","items":[]}));
        std::fs::write(dir.join(format!("{generation}.jsonl")), &data).unwrap();
        std::fs::write(
            dir.join("current"),
            json!({"generation":generation,"end":data.len(),"turnPending":mode=="resume-busy-load"}).to_string(),
        )
        .unwrap();
        let mut peer = Peer::new(root);
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            json!({"taskId":"chat","leaseId":"open"}),
        )
        .await;
        for _ in 0..if expected == "writable" { 1 } else { 2 } {
            let page = read_history(
                &mut peer,
                &db,
                root,
                "temporary",
                json!({"taskId":"chat","summary":true,"localOnly":false}),
            )
            .await;
            assert_eq!(page["result"]["writeAccess"], "checking", "{page}");
            let mut restored = false;
            loop {
                let frame = peer.read().await;
                if frame.get("catalogId").is_some() {
                    peer.send(db.acp_response(frame).await).await;
                    continue;
                }
                if frame["event"]["type"] == "acp.session.updated" {
                    restored = frame["event"]["payload"]["state"]["configOptions"]
                        .as_array()
                        .is_some_and(|options| !options.is_empty());
                }
                if frame["event"]["type"] == "acp.write_access.updated" {
                    assert_eq!(frame["event"]["payload"]["access"], expected);
                    assert_eq!(restored, expected == "writable");
                    break;
                }
            }
        }
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn local_history_reads_committed_pages_and_retained_cursor_without_launching() {
    use sha2::{Digest, Sha256};
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    register_peer(&base.join("agents"), "acp-custom", "hang", true);
    for id in ["test", "other"] {
        db.call("task.put",json!({"id":id,"provider":"acp-custom","projectId":null,"cwd":root.path(),"sessionId":id,"title":"名称","pinned":true,"archived":false,"updatedAt":1.125,"status":"idle"})).await.unwrap();
    }
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"test"));
    let dir = base.join("history").join(&key);
    std::fs::create_dir_all(&dir).unwrap();
    let generation = uuid::Uuid::new_v4().to_string();
    let mut data = String::new();
    for i in 0..22 {
        let turn = json!({"id":i.to_string(),"items":[{"type":"tool","name":"  "},{"type":"message","text":"中文🙂\n内容"}]});
        let entry = if i % 2 == 0 {
            turn
        } else {
            json!({"version":2,"replayFingerprint":"a".repeat(64),"turn":turn})
        };
        data += &format!("{entry}\n");
    }
    let end = data.len();
    data += "{\"id\":\"uncommitted\",\"items\":[]}\n";
    std::fs::write(dir.join(format!("{generation}.jsonl")), &data).unwrap();
    let head = dir.join("current");
    std::fs::write(
        &head,
        json!({"generation":generation,"end":end,"turnPending":true}).to_string(),
    )
    .unwrap();
    let mut peer = Peer::new(root.path());
    let page = read_history(
        &mut peer,
        &db,
        root.path(),
        "temporary",
        json!({"taskId":"test","localOnly":true,"cursor":null}),
    )
    .await;
    assert_eq!(page["snapshotProjectId"], "temporary", "{page}");
    let result = &page["result"];
    assert_eq!(result["writeAccess"], "unavailable");
    assert_eq!(result["updatedAt"], "1970-01-01T00:00:01.125Z");
    assert_eq!(result["turns"].as_array().unwrap().len(), 20);
    assert_eq!(result["turns"][0]["id"], "2");
    assert_eq!(result["turns"][19]["id"], "21");
    assert_eq!(result["turns"][19]["items"][0]["name"], "Tool");
    let cursor = &result["turnsNextCursor"];
    assert!(cursor.is_string());
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    for invalid in [end - 1, data.len()] {
        let forged = URL_SAFE_NO_PAD
            .encode(json!({"task":key,"generation":generation,"end":invalid}).to_string());
        let rejected = read_history(
            &mut peer,
            &db,
            root.path(),
            "temporary",
            json!({"taskId":"test","cursor":forged}),
        )
        .await;
        assert_eq!(rejected["error"], "ACP_HOST_REQUEST_FAILED");
    }
    let lease = format!(
        "history-cache:{}",
        codexly_service::local_catalog::project_path(&dir.canonicalize().unwrap())
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":lease,"owner":"busy","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    let external = read_history(
        &mut peer,
        &db,
        root.path(),
        "temporary",
        json!({"taskId":"test"}),
    )
    .await;
    assert_eq!(external["result"]["writeAccess"], "external");
    assert_eq!(external["result"]["turns"], result["turns"]);
    assert_eq!(
        db.call("acp.storage.release", json!({"key":lease,"owner":"busy"}))
            .await
            .unwrap(),
        true
    );
    let next = uuid::Uuid::new_v4().to_string();
    std::fs::write(dir.join(format!("{next}.jsonl")), "").unwrap();
    std::fs::write(
        &head,
        json!({"generation":next,"previous":[generation],"end":0}).to_string(),
    )
    .unwrap();
    let older = read_history(
        &mut peer,
        &db,
        root.path(),
        "temporary",
        json!({"taskId":"test","cursor":cursor}),
    )
    .await;
    assert!(older["result"].get("writeAccess").is_none());
    assert_eq!(older["result"]["turns"].as_array().unwrap().len(), 2);
    assert_eq!(
        older["result"]["turns"][1]["items"][1]["text"],
        "中文🙂\n内容"
    );
    assert!(older["result"]["turnsNextCursor"].is_null());
    for params in [
        json!({"taskId":"other","cursor":cursor}),
        json!({"taskId":"test","cursor":"broken"}),
    ] {
        assert!(
            read_history(&mut peer, &db, root.path(), "temporary", params).await["error"]
                .is_string()
        );
    }
    std::fs::write(&head, json!({"generation":next,"end":0}).to_string()).unwrap();
    assert!(
        read_history(
            &mut peer,
            &db,
            root.path(),
            "temporary",
            json!({"taskId":"test","cursor":cursor})
        )
        .await["error"]
            .is_string()
    );
    assert!(!base.join("agents/methods").exists());
    peer.finish(true).await;
}

#[tokio::test]
async fn history_views_share_cache_until_last_release_and_project_close() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    db.call(
        "project.register",
        json!({"id":"p","name":"项目","path":root,"createdAt":"2026-12-21"}),
    )
    .await
    .unwrap();
    let mut peer = Peer::new(root);
    let created = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "task.start",
        json!({"engine":"acp-example"}),
    )
    .await;
    let id = &created["result"]["id"];
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(
        id.as_str().unwrap().as_bytes(),
    ));
    let dir = root.join("宿主 data/history").join(key);
    std::fs::create_dir_all(&dir).unwrap();
    let lock = json!({"key":format!("history-cache:{}",codexly_service::local_catalog::project_path(&dir.canonicalize().unwrap()))});
    let first = json!({"taskId":id,"leaseId":"first"});
    let second = json!({"taskId":id,"leaseId":"second"});
    for (project, params) in [
        ("temporary", first.clone()),
        ("p", json!({"taskId":id,"leaseId":" "})),
        ("p", json!({"taskId":id,"leaseId":"🙂".repeat(65)})),
        ("p", json!({"taskId":id,"leaseId":"fake","extra":1})),
    ] {
        assert!(
            task_request(&mut peer, &db, root, project, "task.retain", params).await["error"]
                .is_string()
        );
    }
    for params in [&first, &first, &second] {
        let reply = task_request(&mut peer, &db, root, "p", "task.retain", params.clone()).await;
        assert_eq!(reply, json!({"id":1,"result":null}));
    }
    assert!(
        db.call("acp.storage.read", lock.clone())
            .await
            .unwrap()
            .is_null()
    );
    let page = read_history(&mut peer, &db, root, "p", json!({"taskId":id})).await;
    assert_eq!(page["result"]["writeAccess"], "writable");
    let owner = db.call("acp.storage.read", lock.clone()).await.unwrap();
    assert!(owner["owner"].is_string());
    for _ in 0..2 {
        let reply = task_request(&mut peer, &db, root, "p", "task.release", first.clone()).await;
        assert_eq!(reply, json!({"id":1,"result":null}));
    }
    let page = read_history(&mut peer, &db, root, "p", json!({"taskId":id})).await;
    assert_eq!(page["result"]["writeAccess"], "writable");
    assert_eq!(
        db.call("acp.storage.read", lock.clone()).await.unwrap(),
        owner
    );
    task_request(&mut peer, &db, root, "p", "task.release", second.clone()).await;
    assert!(
        db.call("acp.storage.read", lock.clone())
            .await
            .unwrap()
            .is_null()
    );
    task_request(&mut peer, &db, root, "p", "task.retain", second).await;
    read_history(&mut peer, &db, root, "p", json!({"taskId":id})).await;
    assert!(
        !db.call("acp.storage.read", lock.clone())
            .await
            .unwrap()
            .is_null()
    );
    let closed = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "project.release",
        json!({"projectId":"p"}),
    )
    .await;
    assert_eq!(closed["result"], "p");
    assert!(db.call("acp.storage.read", lock).await.unwrap().is_null());
    peer.finish(true).await;
}

#[tokio::test]
async fn history_view_late_retain_cannot_revive_release_or_bypass_full_lock_table() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let mut peer = Peer::new(root);
    let created = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.start",
        json!({"engine":"acp-example"}),
    )
    .await;
    let id = &created["result"]["id"];
    let mut request = start(root, 1, "temporary");
    request["method"] = json!("task.retain");
    request["params"] = json!({"taskId":id,"leaseId":"view"});
    peer.send(request.clone()).await;
    let pending = peer.read().await;
    assert_eq!(pending["operation"], "task.read");
    request["id"] = json!(2);
    request["method"] = json!("task.release");
    peer.send(request.clone()).await;
    peer.send(json!({"id":3,"method":"agents.progress"})).await;
    assert_eq!(peer.read().await["id"], 3);
    peer.send(db.acp_response(pending).await).await;
    for n in [1, 2] {
        assert_eq!(peer.read().await, json!({"id":n,"result":null}));
    }

    // 模拟锁表满导致的 CAS 拒绝，真实目录中没有其他持有者。
    request["method"] = json!("task.read");
    request["params"] = json!({"taskId":id});
    peer.send(request).await;
    let mut lock = Value::Null;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert_eq!(frame["error"], "ACP_HOST_REQUEST_FAILED");
            break;
        }
        if frame["operation"] == "acp.storage.claim" {
            lock = json!({"key":frame["payload"]["key"]});
            peer.send(json!({"catalogId":frame["catalogId"],"result":false}))
                .await;
        } else {
            peer.send(db.acp_response(frame).await).await;
        }
    }
    let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":id})).await;
    assert_eq!(page["result"]["writeAccess"], "writable");
    assert!(db.call("acp.storage.read", lock).await.unwrap().is_null());
    peer.finish(true).await;
}

#[tokio::test]
async fn session_config_write_saves_confirmed_options_and_preserves_hidden_values() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume", true);
    let mut peer = Peer::new(root);
    db.call("task.put",json!({"id":"bound","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"bound"));
    let dir = base.join("session-initialization");
    let file = dir.join(format!("{key}.json"));
    let method = "session.config.write";
    let change = |id: &str, value: Value| json!({"taskId":"bound","configId":id,"value":value});
    let first = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        method,
        change("flag", json!(true)),
    )
    .await;
    assert_eq!(first["result"][2]["currentValue"], true, "{first}");
    let read = || serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap();
    let mut saved = read();
    assert_eq!(
        saved["configuration"],
        json!({"flag":true,"pick":"a","effort":"low"})
    );
    saved["configuration"]["hidden"] = json!("keep");
    std::fs::write(&file, saved.to_string()).unwrap();
    for invalid in [
        change("flag", json!("true")),
        change("pick", json!("unknown")),
        change("hidden", json!("new")),
    ] {
        let failed = task_request(&mut peer, &db, root, "temporary", method, invalid).await;
        assert!(failed["error"].is_string());
        assert_eq!(read(), saved);
    }
    let lock = format!(
        "session:{}",
        codexly_service::local_catalog::project_path(&dir.canonicalize().unwrap().join(key))
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":lock,"owner":"busy","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    let model = change("pick", json!("b"));
    let busy = task_request(&mut peer, &db, root, "temporary", method, model.clone()).await;
    assert!(busy["error"].is_string());
    assert_eq!(read(), saved);
    assert_eq!(
        db.call("acp.storage.release", json!({"key":lock,"owner":"busy"}))
            .await
            .unwrap(),
        true
    );
    // 在 Agent 回应后、宿主拿到初始化锁前模拟另一端更新，旧请求不得覆盖它。
    let mut request = start(root, 1, "temporary");
    request["method"] = json!(method);
    request["params"] = model.clone();
    peer.send(request).await;
    saved["configuration"]["hidden"] = json!("newer");
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert!(frame["error"].is_string(), "{frame}");
            break;
        }
        if frame["payload"]["key"] == lock && frame["payload"].get("owner").is_none() {
            std::fs::write(&file, saved.to_string()).unwrap();
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert_eq!(read(), saved);
    let changed = task_request(&mut peer, &db, root, "temporary", method, model).await;
    assert_eq!(changed["result"][1]["currentValue"], "b", "{changed}");
    saved["configuration"]["pick"] = json!("b");
    assert_eq!(read(), saved);
    let page = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        json!({"taskId":"bound"}),
    )
    .await;
    assert_eq!(page["result"], changed["result"]);
    assert!(
        db.call("acp.storage.read", json!({"key":lock}))
            .await
            .unwrap()
            .is_null()
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn session_config_resumes_bound_task_without_creating_or_rebinding() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-interleaved", true);
    let mut peer = Peer::new(root);
    let task = json!({"id":"bound","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"});
    db.call("task.put", task).await.unwrap();
    let before = db.call("task.read", json!({"id":"bound"})).await.unwrap();
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"bound"));
    let journal = base.join("session-initialization");
    std::fs::create_dir_all(&journal).unwrap();
    let file = journal.join(format!("{key}.json"));
    let mut record = json!({"version":1,"taskId":"bound","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"wrong","phase":"done","configuration":{"pick":"b","effort":"high","obsolete":true}});
    let method = "session.config.read";
    let params = json!({"taskId":"bound"});
    std::fs::write(&file, record.to_string()).unwrap();
    let rejected = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert!(rejected["error"].is_string());
    assert!(!agents.join("methods").exists());
    record["sessionId"] = json!("hidden-session");
    std::fs::write(&file, record.to_string()).unwrap();
    let history = base.join("history").join(key);
    std::fs::create_dir_all(&history).unwrap();
    let lock = format!(
        "history-cache:{}",
        codexly_service::local_catalog::project_path(&history.canonicalize().unwrap())
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":lock,"owner":"busy","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    let busy = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert!(busy["error"].is_string());
    assert_eq!(
        db.call("acp.storage.release", json!({"key":lock,"owner":"busy"}))
            .await
            .unwrap(),
        true
    );
    let marker = history.join("cache-evicted");
    std::fs::write(&marker, []).unwrap();
    let evicted = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert!(evicted["error"].is_string());
    assert!(marker.exists());
    assert_eq!(
        std::fs::read_to_string(agents.join("methods")).unwrap(),
        "initialize\n"
    );
    std::fs::remove_file(marker).unwrap();
    let policy = history.join("cache-policy.json");
    std::fs::write(
        &policy,
        json!({"replayable":true,"accessedAt":1}).to_string(),
    )
    .unwrap();
    let page = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    let revoked: Value = serde_json::from_slice(&std::fs::read(&policy).unwrap()).unwrap();
    assert_eq!(revoked["replayable"], false);
    assert_eq!(page["result"][0]["currentValue"], "high", "{page}");
    assert_eq!(page["result"][1]["currentValue"], "b");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), record.to_string());
    assert_eq!(
        std::fs::read_to_string(agents.join("methods")).unwrap(),
        "initialize\ninitialize\nsession/resume\nsession/set_config_option\nsession/set_config_option\nsession/close\n"
    );
    let state = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.state.read",
        params.clone(),
    )
    .await;
    assert_eq!(
        state["result"],
        json!({"configOptions":page["result"],"availableCommands":[]}),
        "{state}"
    );
    register_peer(&agents, "acp-custom", "resume-config-error", true);
    let failed = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert_eq!(failed, json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"}));
    assert!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .ends_with("session/set_config_option\nsession/close\n")
    );
    assert!(
        db.call("acp.storage.read", json!({"key":lock}))
            .await
            .unwrap()
            .is_null()
    );
    std::fs::remove_file(file).unwrap();
    // loadSession 也支持恢复。分别验证恢复失败和未声明任何恢复能力时不重建。
    for mode in ["resume-fail", "settings"] {
        register_peer(&agents, "acp-custom", mode, true);
        let failed = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
        assert_eq!(failed, json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"}));
    }
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("session/new")
    );
    assert_eq!(
        db.call("task.read", json!({"id":"bound"})).await.unwrap(),
        before
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_load_commits_only_complete_text_replay_and_reuses_pages() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"cold"));
    let external = tempfile::tempdir().unwrap();
    let folder =
        codexly_service::local_catalog::project_path(&external.path().canonicalize().unwrap());
    let journal = base.join("session-initialization");
    std::fs::create_dir_all(&journal).unwrap();
    std::fs::write(journal.join(format!("{key}.json")),json!({"version":1,"phase":"done","taskId":"cold","provider":"acp-custom","projectId":null,"sessionId":"hidden-session","cwd":root,"additionalDirectories":[folder]}).to_string()).unwrap();
    let dir = base.join("history").join(key);
    db.call("task.put",json!({"id":"cold","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let local = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"cold","localOnly":true}),
    )
    .await;
    assert_eq!(local["result"]["turns"], json!([]));
    assert!(!agents.join("methods").exists());
    // 在最后一次目录复核前取消，此时正文已经写完但仍不可见。
    register_peer(&agents, "acp-custom", "load-text", true);
    let mut request = start(root, 7, "temporary");
    request["method"] = json!("task.read");
    request["params"] = json!({"taskId":"cold"});
    peer.send(request).await;
    let mut reads = 0;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert_eq!(frame, json!({"id":7,"error":"ACP_HOST_REQUEST_FAILED"}));
            break;
        }
        if frame["operation"] == "task.read" {
            reads += 1;
            if reads == 3 {
                peer.send(json!({"cancelId":7})).await;
            }
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert_eq!(reads, 3);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    std::fs::write(dir.join("cache-evicted"), []).unwrap();
    for mode in ["load-error", "load-tool", "load-text"] {
        register_peer(&agents, "acp-custom", mode, true);
        let page = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"cold","summary":true,"localOnly":false}),
        )
        .await;
        if mode != "load-text" {
            assert_eq!(page["error"], "ACP_HOST_REQUEST_FAILED", "{page}");
            assert!(!dir.join("current").exists());
            assert!(dir.join("cache-evicted").exists());
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
            continue;
        }
        let policy: Value =
            serde_json::from_slice(&std::fs::read(dir.join("cache-policy.json")).unwrap()).unwrap();
        assert_eq!(policy["replayable"], true);
        assert!(!dir.join("cache-evicted").exists());
        let head: Value =
            serde_json::from_slice(&std::fs::read(dir.join("current")).unwrap()).unwrap();
        assert_eq!(head["recent"].as_array().unwrap().len(), 20);
        let data = std::fs::read_to_string(
            dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap())),
        )
        .unwrap();
        assert_eq!(head["end"], data.len());
        let first: Value = serde_json::from_str(data.lines().next().unwrap()).unwrap();
        // 由 Node 的 JSON.stringify + SHA-256 生成，冻结字段顺序、中文和 emoji 的字节语义。
        assert_eq!(
            first["replayFingerprint"],
            "f014c76e9545f1614878537592fbe2e968d09b70f1fda4718920e3affffdba10"
        );
        assert_eq!(first["acpMessageId"], "user-0");
        let result = &page["result"];
        assert_eq!(result["writeAccess"], "writable");
        assert_eq!(result["turns"][0]["id"], "acp:history:user-2", "{page}");
        assert_eq!(result["turns"][19]["items"][0]["text"], "重复问题");
        assert_eq!(result["turns"][19]["items"][1]["text"], "回复🙂");
        assert_eq!(result["turns"][19]["startedAt"], Value::Null);
        let older = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"cold","cursor":result["turnsNextCursor"]}),
        )
        .await;
        assert_eq!(older["result"]["turns"].as_array().unwrap().len(), 2);
        assert_eq!(older["result"]["turns"][0]["id"], "acp:history:user-0");
        // 未请求写入权的缓存读取不再启动 Agent，正文及分页游标保持一致。
        let mut expected = page;
        expected["result"]["writeAccess"] = json!("unavailable");
        assert_eq!(
            read_history(&mut peer, &db, root, "temporary", json!({"taskId":"cold"})).await,
            expected
        );
    }
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    let roots = std::fs::read_to_string(agents.join("methods.roots")).unwrap();
    assert_eq!(
        roots.lines().last(),
        Some(json!(["session/load", [folder]]).to_string().as_str())
    );
    assert_eq!(log.matches("session/load").count(), 4);
    assert!(!log.contains("session/new"));
    peer.finish(true).await;
}

fn check_children(items: &Value, nested_stop_reason: &str) {
    let items = &items.as_array().unwrap()[10..];
    assert_eq!(items.len(), 7, "{items:?}");
    assert_eq!(
        items[0],
        json!({"id":"acp:child:%E5%AD%90%3A1:","type":"acp_subagent","sessionId":"子:1","parentSessionId":"hidden-session","title":"检查","state":"idle"})
    );
    assert_eq!(
        items[1],
        json!({"id":"acp:child:nested:","type":"acp_subagent","sessionId":"nested","parentSessionId":"子:1","title":"分析","description":"查看变动","state":"idle","stopReason":nested_stop_reason})
    );
    assert_eq!(
        items[2]["id"],
        "acp:child:%E5%AD%90%3A1:acp:message:assistant:final"
    );
    assert_eq!(items[2]["text"], "子回复");
    assert_eq!(
        items[3]["id"],
        "acp:child:nested:acp:message:assistant:final"
    );
    assert_eq!(items[3]["text"], "嵌套回复");
    assert_eq!(items[4]["id"], "acp:child:%E5%AD%90%3A1:acp:tool:edit");
    assert_eq!(items[4]["output"], "成功");
    assert_eq!(items[5]["text"], "嵌套计划");
    assert_eq!(items[6]["text"], "委派");
}

#[tokio::test]
async fn codex_history_keeps_live_subagent_sessions_for_followups() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register_peer(
        &root.join("宿主 data/agents"),
        "codex",
        "replay-followups",
        true,
    );
    db.call("task.put",json!({"id":"chat","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"chat"})).await;
    let turns = &page["result"]["turns"];
    assert_eq!(turns.as_array().unwrap().len(), 2, "{turns}");
    for (index, session) in ["leaf", "leaf2"].iter().enumerate() {
        let items = &turns[index]["items"];
        assert_eq!(items[1]["sessionId"], *session);
        assert_eq!(items[1]["stopReason"], "completed");
        assert_eq!(
            items[2]["id"],
            format!(
                "{}acp:message:assistant:reply",
                items[1]["id"].as_str().unwrap()
            )
        );
        assert_eq!(items[2]["text"], "子回复");
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn history_load_merges_tool_updates_and_keeps_message_boundaries() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    register_peer(&base.join("agents"), "acp-custom", "load-complex", true);
    db.call("task.put",json!({"id":"complex","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"complex"}),
    )
    .await;
    let items = &page["result"]["turns"][0]["items"];
    assert_eq!(
        items[1],
        json!({"id":"acp:message:thought:local-2","type":"reasoning","content":"","summary":"公开摘要"}),
        "{page}"
    );
    assert_eq!(items[2]["text"], "开始");
    assert_eq!(
        items[3],
        json!({"id":"acp:tool:edit","type":"tool","name":"编辑","status":"completed","input":{"path":"a.txt","line":2},"output":"完成"})
    );
    assert_eq!(
        items[4]["changes"][0],
        json!({"path":"a.txt","kind":"update","stats":{"additions":1,"removals":1},"diff":"--- a.txt\n+++ a.txt\n@@ -2,1 +2,1 @@\n-b\n+B\n"})
    );
    assert_eq!(items[5]["id"], "acp:message:assistant:segment-4");
    assert_eq!(items[5]["text"], "结束");
    assert_eq!(items[6]["status"], "failed");
    assert_eq!(items[7]["text"], "尾声");
    assert_eq!(
        items[8],
        json!({"id":"acp:compaction:c","type":"compaction","status":"completed","summary":"完整摘要"})
    );
    assert_eq!(items[9]["phase"], "commentary");
    assert_eq!(items[9]["text"], "进度\n已同步");
    check_children(items, "completed");
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"complex"));
    let dir = base.join("history").join(key);
    let head: Value = serde_json::from_slice(&std::fs::read(dir.join("current")).unwrap()).unwrap();
    let entry: Value = serde_json::from_slice(
        &std::fs::read(dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap())))
            .unwrap(),
    )
    .unwrap();
    // Node JSON.stringify 的消息与工具序列不含派生文件卡片。
    assert_eq!(
        entry["replayFingerprint"],
        "1a89ce061d3518dacfa5897f0cdcea405130466633565f66b719efe4cdd148e9"
    );
    // 模拟工具执行期间断线，旧投影中含仅本地可见的子任务与压缩事件。
    let mut interrupted = entry.clone();
    interrupted["replayFingerprint"] = json!("0".repeat(64));
    interrupted["turn"]["id"] = json!("local-complex");
    let prior = interrupted["turn"]["items"].as_array_mut().unwrap();
    prior.truncate(8);
    prior[7]["text"] = json!("尾");
    prior[3]["status"] = json!("running");
    prior[3]["name"] = json!("Tool");
    prior[3].as_object_mut().unwrap().shift_remove("output");
    prior.remove(4);
    let child = json!({"id":"acp:child:one","type":"tool","name":"子任务","status":"completed"});
    let compact = json!({"id":"compact","type":"compaction","status":"completed"});
    prior.insert(3, child.clone());
    prior.insert(2, compact.clone());
    let generation = uuid::Uuid::new_v4().to_string();
    let data = format!("{interrupted}\n");
    std::fs::write(dir.join(format!("{generation}.jsonl")), &data).unwrap();
    std::fs::write(
        dir.join("current"),
        json!({"generation":generation,"end":data.len(),"turnPending":true}).to_string(),
    )
    .unwrap();
    let recovered = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"complex"}),
    )
    .await;
    let restored = &recovered["result"]["turns"][0];
    assert_eq!(restored["id"], "local-complex");
    let result = &restored["items"];
    assert_eq!(result[2], compact);
    assert_eq!(result[4], child);
    assert_eq!(result[5], items[3]);
    assert_eq!(result[9]["text"], "尾声");
    assert_eq!(result[10], items[8]);
    assert_eq!(result[11], items[9]);
    assert_eq!(result[12], items[10]);
    assert_eq!(result[6], items[4]);
    // 同一工具已有相互矛盾的终态输出时，不得覆盖本地输出或清除待修复标记。
    let mut conflict = entry.clone();
    conflict["turn"]["items"][3]["output"] = json!("本地结果");
    conflict["replayFingerprint"] = json!("1".repeat(64));
    let generation = uuid::Uuid::new_v4().to_string();
    let data = format!("{conflict}\n");
    let current = json!({"generation":generation,"end":data.len(),"turnPending":true}).to_string();
    std::fs::write(dir.join(format!("{generation}.jsonl")), data).unwrap();
    std::fs::write(dir.join("current"), &current).unwrap();
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"complex"}),
    )
    .await;
    assert_eq!(page["result"]["turns"][0], conflict["turn"]);
    assert_eq!(
        std::fs::read_to_string(dir.join("current")).unwrap(),
        current
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_large_tool_attachments_are_committed_and_exported_by_task() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    let hash = |v: &str| codexly_service::encoding::encode_lower_hex(Sha256::digest(v.as_bytes()));
    let dir = base.join("history").join(hash("large"));
    for (task, session) in [("large", "hidden-session"), ("other", "other")] {
        db.call("task.put",json!({"id":task,"provider":"acp-custom","projectId":null,"cwd":root,"sessionId":session,"title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    }
    let mut peer = Peer::new(root);
    register_peer(&agents, "acp-custom", "load-large-error", true);
    let params = json!({"taskId":"large"});
    assert!(
        read_history(&mut peer, &db, root, "temporary", params.clone()).await["error"].is_string()
    );
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    register_peer(&agents, "acp-custom", "load-large", true);
    let page = read_history(&mut peer, &db, root, "temporary", params).await;
    let tool = &page["result"]["turns"][0]["items"][1];
    let files = &tool["outputAttachments"];
    assert_eq!(tool["output"], format!("{}\n…", "a".repeat(256)), "{page}");
    assert_eq!(files.as_array().unwrap().len(), 3);
    assert_eq!(files[0]["name"], "工具输入-1.txt");
    assert_eq!(
        files[1]["id"],
        "history-77b3ff1a88299b408fc2396b1081e2b2340370c4bae05fd5276425f880307b5d"
    );
    assert_eq!(files[2]["size"], 7);
    let head: Value = serde_json::from_slice(&std::fs::read(dir.join("current")).unwrap()).unwrap();
    let data =
        std::fs::read(dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap()))).unwrap();
    assert!(data.len() < 4096);
    let entry: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(
        entry["replayFingerprint"],
        "54dc2fe82af8be30ed86dad9e1aae2ec24a0151eb1a61ddc46b59f3a29c62464"
    );
    // 已有仓储同时缺正文和引用，回放还带来一条新消息。三者必须一起可用。
    let storage = dir.join("content-attachments");
    let blob = storage.join("blobs").join(hash("large")).join(hash("🙂尾"));
    let reference = storage
        .join("references")
        .join(hash("large"))
        .join(hash(files[2]["id"].as_str().unwrap()));
    std::fs::remove_file(&blob).unwrap();
    std::fs::remove_file(&reference).unwrap();
    let mut pending = head.clone();
    pending["turnPending"] = json!(true);
    std::fs::write(dir.join("current"), pending.to_string()).unwrap();
    register_peer(&agents, "acp-custom", "load-large-more", true);
    let repaired = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"large"})).await;
    let extra = &repaired["result"]["turns"][1]["items"][0];
    assert_eq!(extra["text"], "新增");
    let image = &extra["attachments"][0];
    let result = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "attachment.export",
        json!({"taskId":"large","attachmentId":image["id"]}),
    )
    .await;
    assert_eq!(result["result"]["attachment"]["mediaType"], "image/gif");
    assert_eq!(std::fs::read_to_string(&blob).unwrap(), "🙂尾");
    assert!(reference.is_file());
    // 模拟淘汰进程刚移除历史头及部分附件就退出。冷重建要补回缺口并复用完整文件。
    std::fs::write(dir.join("cache-evicted"), []).unwrap();
    std::fs::remove_file(dir.join("current")).unwrap();
    std::fs::remove_file(&blob).unwrap();
    let rebuilt = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"large"})).await;
    assert_eq!(rebuilt["result"]["turns"], repaired["result"]["turns"]);
    assert_eq!(std::fs::read_to_string(&blob).unwrap(), "🙂尾");
    assert!(!dir.join("cache-evicted").exists());
    peer.finish(true).await;
    let mut peer = Peer::new(root);
    let method = "attachment.export";
    let id = &files[2]["id"];
    for p in [
        json!({"taskId":"other","attachmentId":id}),
        json!({"taskId":"large","attachmentId":id,"maxBytes":6}),
    ] {
        assert_eq!(
            task_request(&mut peer, &db, root, "temporary", method, p).await["error"],
            "ATTACHMENT_NOT_FOUND"
        );
    }
    let range = json!({"taskId":"large","attachmentId":id,"maxBytes":7,"range":"bytes=4-6"});
    let part = task_request(&mut peer, &db, root, "temporary", method, range.clone()).await;
    assert_eq!(part["result"]["attachment"], files[2]);
    assert_eq!(part["result"]["range"]["start"], 4);
    assert_eq!(part["result"]["range"]["data"], "5bC-");
    assert!(part["result"].get("path").is_none());
    let p = json!({"taskId":"large","attachmentId":id,"maxBytes":7});
    let exported = task_request(&mut peer, &db, root, "temporary", method, p.clone()).await;
    assert_eq!(exported["result"]["attachment"], files[2]);
    let path = Path::new(exported["result"]["path"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(path).unwrap(), "🙂尾");
    std::fs::write(&blob, "1234567").unwrap();
    assert!(
        task_request(&mut peer, &db, root, "temporary", method, range).await["error"].is_string()
    );
    assert!(task_request(&mut peer, &db, root, "temporary", method, p).await["error"].is_string());
    assert_eq!(std::fs::read_to_string(path).unwrap(), "🙂尾");
    peer.finish(true).await;
}

#[tokio::test]
async fn history_media_replay_preserves_anchors_and_verifies_exports() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    register_peer(&base.join("agents"), "acp-custom", "load-media", true);
    db.call("task.put",json!({"id":"media","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"媒体","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"media"})).await;
    let turns = &page["result"]["turns"];
    let first = &turns[0]["items"];
    assert_eq!(first[0]["text"], "前🙂后", "{page}");
    assert_eq!(first[1]["text"], "答复");
    assert_eq!(first[0]["attachments"], first[1]["attachments"]);
    assert_eq!(first[1]["attachments"].as_array().unwrap().len(), 1);
    let image = &first[0]["attachments"][0];
    assert_eq!(image["mediaType"], "image/png");
    assert_eq!(
        image["id"],
        "history-40cbece8a2ce0ada4b91e36e5b92f558e6b9d46ea91da82d9cd84615aa5ab6d8"
    );
    let inline = &turns[2]["items"][0];
    assert_eq!(inline["text"], "前🙂后");
    assert_eq!(inline["attachments"][0]["name"], "图片.png");
    assert_eq!(
        turns[2]["items"][1]["text"],
        "[@image](data:image/gif;base64,R0lGODlh)"
    );
    let mixed = &turns[3]["items"][0];
    assert_eq!(
        mixed["text"],
        "左[@image](data:image/png;base64,中[@image](data:image/jpeg;base64,R0lGODlh)右"
    );
    assert_eq!(mixed["attachments"], inline["attachments"]);
    let second = &turns[1]["items"][1];
    assert_eq!(second["text"], "[图片]");
    let file = &second["attachments"][0];
    assert_eq!(file["name"], "data.exe");
    assert_eq!(file["mediaType"], "application/octet-stream");
    let dir = base
        .join("history")
        .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            b"media",
        )));
    let head: Value = serde_json::from_slice(&std::fs::read(dir.join("current")).unwrap()).unwrap();
    let body = std::fs::read_to_string(
        dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap())),
    )
    .unwrap();
    assert!(!body.contains("iVBOR") && !body.contains("private"));
    let entry: Value = serde_json::from_str(body.lines().next().unwrap()).unwrap();
    assert_eq!(
        entry["replayFingerprint"],
        "a123b042e19355416f712f8e31af008be6a059b97c6501837fa6a009b257ef2e"
    );
    for (item, extension, expected) in [
        (image, "png", b"\x89PNG\r\n\x1a\n".as_slice()),
        (
            &inline["attachments"][0],
            "png",
            b"\x89PNG\r\n\x1a\n".as_slice(),
        ),
        (file, "bin", b"abc".as_slice()),
    ] {
        let result = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "attachment.export",
            json!({"taskId":"media","attachmentId":item["id"]}),
        )
        .await;
        assert_eq!(result["result"]["attachment"], *item);
        let path = Path::new(result["result"]["path"].as_str().unwrap());
        assert_eq!(path.extension().unwrap(), extension);
        assert!(std::fs::read(path).unwrap().starts_with(expected));
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn history_repair_keeps_local_identity_repeated_turns_and_previous_cursor() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"repair"));
    let dir = base.join("history").join(&key);
    std::fs::create_dir_all(&dir).unwrap();
    db.call("task.put",json!({"id":"repair","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"恢复","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let generation = uuid::Uuid::new_v4().to_string();
    let file = dir.join(format!("{generation}.jsonl"));
    let mut data = String::from("{\"id\":\"fork\",\"items\":[]}\n");
    for i in 0..21 {
        if i == 19 {
            data += "{\"id\":\"background\",\"acpBackground\":true,\"items\":[]}\n";
        }
        let mut turn = json!({"id":format!("local-{i}"),"items":[{"id":"original","type":"message","role":"user","text":"重复问题"},{"id":"reply","type":"message","role":"assistant","text":"回复🙂"}]});
        // 两次相同提问在本地的顺序相反，只有原生 ID 能区分各自身份。
        if i == 16 || i == 17 {
            turn = json!({"version":2,"acpMessageId":format!("user-{}",33-i),"replayFingerprint":"0".repeat(64),"turn":turn});
        }
        if i == 20 {
            turn["items"][0]["attachments"] = json!([{"id":"original-file"}]);
            turn["items"][1]["text"] = json!("回复");
            turn["startedAt"] = json!("2026-01-01T00:00:00.000Z");
            turn["completedAt"] = Value::Null;
            turn["status"] = json!("interrupted");
            turn["error"] = Value::Null;
            turn = json!({"version":2,"acpMessageId":"user-20","replayFingerprint":"0".repeat(64),"turn":turn});
        }
        data += &format!("{turn}\n");
    }
    std::fs::write(&file, &data).unwrap();
    let head = dir.join("current");
    let old = json!({"generation":generation,"end":data.len(),"forkPrefix":1,"turnPending":true})
        .to_string();
    std::fs::write(&head, &old).unwrap();
    let mut peer = Peer::new(root);
    let prior = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"repair","localOnly":true}),
    )
    .await;
    let params = json!({"taskId":"repair"});
    for mode in ["load-error", "load-short"] {
        register_peer(&agents, "acp-custom", mode, true);
        let fallback = read_history(&mut peer, &db, root, "temporary", params.clone()).await;
        assert_eq!(fallback["result"]["turns"], prior["result"]["turns"]);
        assert_eq!(std::fs::read_to_string(&head).unwrap(), old);
    }
    register_peer(&agents, "acp-custom", "load-text", true);
    // 模拟回放写完、切换代际前另一来源发布了新头。旧请求不得清除新的修复标记。
    let changed =
        json!({"generation":generation,"end":data.len(),"forkPrefix":1,"incomplete":true})
            .to_string();
    let mut request = start(root, 8, "temporary");
    request["method"] = json!("task.read");
    request["params"] = params.clone();
    peer.send(request).await;
    let mut reads = 0;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert_eq!(frame["result"]["turns"], prior["result"]["turns"]);
            break;
        }
        if frame["operation"] == "task.read" {
            reads += 1;
            if reads == 3 {
                std::fs::write(&head, &changed).unwrap();
            }
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert_eq!(std::fs::read_to_string(&head).unwrap(), changed);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
    let page = read_history(&mut peer, &db, root, "temporary", params.clone()).await;
    let turns = &page["result"]["turns"];
    assert_eq!(turns[19]["id"], "acp:history:user-21");
    assert_eq!(turns[18]["id"], "local-20");
    assert_eq!(turns[18]["items"][1]["text"], "回复🙂");
    assert_eq!(
        turns[18]["items"][0]["attachments"][0]["id"],
        "original-file"
    );
    assert_eq!(turns[18]["startedAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(turns[18]["status"], "interrupted");
    assert_eq!(turns[13]["id"], "local-17");
    assert_eq!(turns[14]["id"], "local-16");
    assert_eq!(turns[16]["id"], "background");
    let current: Value = serde_json::from_slice(&std::fs::read(&head).unwrap()).unwrap();
    assert_eq!(current["turnPending"], false);
    assert_eq!(current["forkPrefix"], 1);
    assert_eq!(current["previous"], json!([generation]));
    let older = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"repair","cursor":prior["result"]["turnsNextCursor"]}),
    )
    .await;
    assert_eq!(older["result"]["turns"][0]["id"], "fork");
    assert_eq!(older["result"]["turns"][2]["id"], "local-1");
    let first = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"repair","cursor":page["result"]["turnsNextCursor"]}),
    )
    .await;
    assert_eq!(first["result"]["turns"][3]["id"], "local-2");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), data);
    assert_eq!(
        read_history(&mut peer, &db, root, "temporary", params).await,
        page
    );
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/load")
            .count(),
        4
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_repair_requires_unique_displaced_fingerprint_and_retains_trailing_background() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");

    db.call("task.put",json!({"id":"order","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"历史","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let dir = base
        .join("history")
        .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            b"order",
        )));
    std::fs::create_dir_all(&dir).unwrap();
    let mut peer = Peer::new(root);
    let turn = |id: &str, text: &str| json!({"id":id,"items":[{"id":"m","type":"message","role":"user","text":text}]});
    let a = turn("local-a", "甲");
    let b = turn("local-b", "乙");
    let extra = turn("extra", "乙");
    let tail = json!({"id":"tail","acpBackground":true,"items":[]});
    for ambiguous in [true, false] {
        register_peer(
            &base.join("agents"),
            "acp-custom",
            if ambiguous {
                "load-order-repeat"
            } else {
                "load-order"
            },
            true,
        );
        let generation = uuid::Uuid::new_v4().to_string();
        let mut data = format!("{a}\n{b}\n");
        if ambiguous {
            data += &format!("{extra}\n");
        }
        data += &format!("{tail}\n");
        let current =
            json!({"generation":generation,"end":data.len(),"incomplete":true}).to_string();
        std::fs::write(dir.join(format!("{generation}.jsonl")), data).unwrap();
        std::fs::write(dir.join("current"), &current).unwrap();
        let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"order"})).await;
        if ambiguous {
            assert_eq!(page["result"]["turns"], json!([a, b, extra, tail]));
            assert_eq!(
                std::fs::read_to_string(dir.join("current")).unwrap(),
                current
            );
        } else {
            assert_eq!(page["result"]["turns"], json!([b, a, tail]));
        }
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn history_selective_repair_preserves_local_turns_tools_and_fingerprints() {
    use sha2::{Digest, Sha256};
    for engine in ["acp-codefree-o", "acp-antigravity-acp"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        if engine == "acp-codefree-o" {
            register_peer(&agents, engine, "load-complex", true);
            let account = root.join(".codefree-o/.local/share");
            std::fs::create_dir_all(&account).unwrap();
            std::fs::write(account.join("codefree.json"), "{}").unwrap();
        } else {
            #[cfg(unix)]
            register_agy_peer(&agents, "load-complex");
            #[cfg(not(unix))]
            continue;
        }
        db.call("task.put",json!({"id":"select","provider":engine,"projectId":null,"cwd":root,"sessionId":"hidden-session","title":"修复","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let dir = base
            .join("history")
            .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
                b"select",
            )));
        std::fs::create_dir_all(&dir).unwrap();
        let codefree = engine == "acp-codefree-o";
        let user = json!({"id":"original","type":"message","role":"user","text":"检查","attachments":[{"id":"keep"}]});
        let assistant = json!({"id":"acp:message:assistant:local-2","type":"message","role":"assistant","text":"开始结束尾声"});
        let tool = json!({"id":if codefree {"acp:tool:edit"} else {"acp:tool:old"},"type":"tool","name":"Tool","status":"completed","input":"本地输入","output":"Edit applied successfully.","outputAttachments":[{"id":"old-file"}]});
        let entry = json!({"version":2,"acpMessageId":"old","replayFingerprint":"a".repeat(64),"turn":{"id":"keep","status":"completed","items":[user,assistant,tool]}});
        let skipped =
            json!({"id":"skipped","items":[{"id":"acp:tool:other","type":"tool","name":"保留"}]});
        let tail = json!({"id":"tail","items":[]});
        let generation = uuid::Uuid::new_v4().to_string();
        let data = format!("{skipped}\n{entry}\n{tail}\n");
        let current = dir.join("current");
        std::fs::write(dir.join(format!("{generation}.jsonl")), &data).unwrap();
        std::fs::write(
            &current,
            json!({"generation":generation,"end":data.len()}).to_string(),
        )
        .unwrap();
        let mut peer = Peer::new(root);
        let local = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"select","localOnly":true}),
        )
        .await;
        assert_eq!(local["result"]["turns"][1], entry["turn"]);
        assert!(!agents.join("methods").exists());
        if codefree {
            let summary = read_history(
                &mut peer,
                &db,
                root,
                "temporary",
                json!({"taskId":"select","summary":true}),
            )
            .await;
            assert_eq!(summary["snapshotProjectId"], "temporary");
            assert_eq!(summary["result"]["writeAccess"], "checking");
            assert_eq!(summary["result"]["turns"], local["result"]["turns"]);
            loop {
                let frame = peer.read().await;
                if frame.get("catalogId").is_some() {
                    peer.send(db.acp_response(frame).await).await;
                    continue;
                }
                assert_eq!(
                    frame,
                    json!({"projectId":"temporary","event":{"provider":"acp-codefree-o","type":"acp.write_access.updated","taskId":"select","payload":{"access":"writable","historyChanged":true}}})
                );
                break;
            }
        }
        let params = json!({"taskId":"select"});
        let page = read_history(&mut peer, &db, root, "temporary", params.clone()).await;
        let turns = &page["result"]["turns"];
        assert!(
            !turns[1]["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["type"] == "compaction" || item["id"] == "acp:delegation:m")
        );
        assert_eq!(turns[0], skipped);
        assert_eq!(turns[1]["id"], "keep");
        assert_eq!(turns[2], tail);
        assert_eq!(turns.as_array().unwrap().len(), 3);
        let items = &turns[1]["items"];
        assert_eq!(items[0], user);
        if codefree {
            let mut expected = tool.clone();
            expected["name"] = json!("编辑");
            assert_eq!(items[2], expected);
            assert_eq!(items[3]["id"], "acp:tool:edit:files");
            assert_eq!(items[1], assistant);
        } else {
            assert_eq!(items[1]["phase"], "commentary");
            assert_eq!(items[1]["text"], "开始");
            assert_eq!(items[2]["text"], "结束");
            assert_eq!(items[3], tool);
            assert_eq!(items[4]["phase"], "final_answer");
            assert_eq!(items[4]["text"], "尾声");
            assert_eq!(items[4]["id"], assistant["id"]);
        }
        let head: Value = serde_json::from_slice(&std::fs::read(&current).unwrap()).unwrap();
        assert_eq!(head["previous"][0], generation);
        let body = std::fs::read_to_string(
            dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap())),
        )
        .unwrap();
        let saved: Value = serde_json::from_str(body.lines().nth(1).unwrap()).unwrap();
        assert_eq!(saved["acpMessageId"], "old");
        assert_eq!(saved["replayFingerprint"], entry["replayFingerprint"]);
        assert_eq!(
            read_history(&mut peer, &db, root, "temporary", params).await,
            page
        );
        assert_eq!(
            std::fs::read_to_string(agents.join("methods"))
                .unwrap()
                .matches("session/load")
                .count(),
            1
        );
        // 任务、工具标题或用户问题相似都不足以认定匹配，未命中不能发布新代际。
        let mut mismatch = entry.clone();
        if codefree {
            mismatch["turn"]["items"][2]["id"] = json!("acp:tool:different");
        } else {
            mismatch["turn"]["items"][1]["text"] = json!("开始结束不同");
        }
        let generation = uuid::Uuid::new_v4().to_string();
        let data = format!("{mismatch}\n");
        let unchanged = json!({"generation":generation,"end":data.len()}).to_string();
        std::fs::write(dir.join(format!("{generation}.jsonl")), data).unwrap();
        std::fs::write(&current, &unchanged).unwrap();
        let page = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"select"}),
        )
        .await;
        assert_eq!(page["result"]["turns"][0], mismatch["turn"]);
        assert_eq!(std::fs::read_to_string(&current).unwrap(), unchanged);
        assert_eq!(
            std::fs::read_to_string(agents.join("methods"))
                .unwrap()
                .matches("session/load")
                .count(),
            2
        );
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn history_steering_recovers_followups_without_splitting_the_original_turn() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    db.call("task.put",json!({"id":"steer","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"引导","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let dir = base
        .join("history")
        .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            b"steer",
        )));
    std::fs::create_dir_all(&dir).unwrap();
    let original = json!({"version":2,"acpMessageId":"original","replayFingerprint":"0".repeat(64),"turn":{
    "id":"local","status":"failed","error":"待确认","items":[
        {"type":"message","id":"input","role":"user","text":"原始问题"},
        {"type":"message","id":"progress","role":"assistant","text":"准备中"},
        {"type":"message","id":"guide-local","role":"user","text":"改用这个方案","attachments":[{"kind":"file","id":"original-file","name":"方案.txt"}]},
        {"type":"message","id":"again","role":"user","text":"接着做"}
    ]}});
    let independent = json!({"version":2,"acpMessageId":"independent","replayFingerprint":"1".repeat(64),"turn":{"id":"next","items":[{"id":"again-next","type":"message","role":"user","text":"接着做"}]}});
    let mut peer = Peer::new(root);
    for mode in [
        "load-steer-link",
        "load-steer-markdown",
        "load-steer-wrong",
        "load-steer-known",
    ] {
        register_peer(&agents, "acp-custom", mode, true);
        let generation = uuid::Uuid::new_v4().to_string();
        let data = format!("{original}\n{independent}\n");
        std::fs::write(dir.join(format!("{generation}.jsonl")), &data).unwrap();
        std::fs::write(
            dir.join("current"),
            json!({"generation":generation,"end":data.len(),"turnPending":true}).to_string(),
        )
        .unwrap();
        let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"steer"})).await;
        let turns = &page["result"]["turns"];
        if matches!(mode, "load-steer-wrong" | "load-steer-known") {
            assert_eq!(turns, &json!([original["turn"], independent["turn"]]));
            let head: Value =
                serde_json::from_slice(&std::fs::read(dir.join("current")).unwrap()).unwrap();
            assert_eq!(head["generation"], generation);
            continue;
        }
        assert_eq!(turns[0]["items"][4]["text"], "补齐的回答", "{mode}: {page}");
        assert_eq!(turns.as_array().unwrap().len(), 2);
        assert_eq!(turns[0]["status"], "failed");
        assert_eq!(turns[0]["id"], "local");
        assert_eq!(
            &turns[0]["items"].as_array().unwrap()[..4],
            original["turn"]["items"].as_array().unwrap()
        );
        assert_eq!(turns[1], independent["turn"]);
        let head: Value =
            serde_json::from_slice(&std::fs::read(dir.join("current")).unwrap()).unwrap();
        let saved = std::fs::read_to_string(
            dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap())),
        )
        .unwrap();
        assert!(!saved.contains("not-read"));
        let entry: Value = serde_json::from_str(saved.lines().next().unwrap()).unwrap();
        assert_eq!(entry["acpMessageId"], "original");
        assert_ne!(entry["replayFingerprint"], original["replayFingerprint"]);
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn history_steering_continuation_requires_verified_target_attachment_without_receipt() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    register_peer(
        &base.join("agents"),
        "acp-custom",
        "load-continuation",
        true,
    );
    db.call("task.put",json!({"id":"target","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"接续","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let hash = |bytes: &[u8]| codexly_service::encoding::encode_lower_hex(Sha256::digest(bytes));
    let key = hash(b"target");
    let history = base.join("history");
    let dir = history.join(&key);
    let blobs = history.join("task-attachments/blobs").join(&key);
    let refs = history.join("task-attachments/references").join(&key);
    for path in [&dir, &blobs, &refs] {
        std::fs::create_dir_all(path).unwrap();
    }
    let text = "历史正文";
    let blob = hash(text.as_bytes());
    let name = "接续记录.md";
    let id = format!(
        "history-{}",
        hash(
            json!(["target", "text", "text/plain", name, text.len(), blob])
                .to_string()
                .as_bytes()
        )
    );
    let mut file =
        json!({"id":id,"name":name,"kind":"text","mediaType":"text/plain","size":text.len()});
    std::fs::write(
        refs.join(hash(id.as_bytes())),
        json!({"schemaVersion":1,"attachment":file,"blobKey":blob}).to_string(),
    )
    .unwrap();
    file["continuationSourceTaskId"] = json!("source");
    let user = json!({"id":"input","role":"user","type":"message","text":"继续补测试","attachments":[file]});
    let turn = json!({"id":"local","items":[user]});
    let data = format!("{turn}\n");
    let generation = uuid::Uuid::new_v4().to_string();
    std::fs::write(dir.join(format!("{generation}.jsonl")), &data).unwrap();
    std::fs::write(
        dir.join("current"),
        json!({"generation":generation,"end":data.len(),"turnPending":true}).to_string(),
    )
    .unwrap();
    let mut peer = Peer::new(root);
    for content in ["错误正文", text] {
        std::fs::write(blobs.join(&blob), content).unwrap();
        for max in [text.len() - 1, text.len()] {
            let reply = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "attachment.export",
                json!({"taskId":"target","attachmentId":id,"maxBytes":max}),
            )
            .await;
            if content == text && max == text.len() {
                assert_eq!(
                    std::fs::read_to_string(reply["result"]["path"].as_str().unwrap()).unwrap(),
                    text
                );
            } else {
                assert_eq!(reply["error"], "ATTACHMENT_NOT_FOUND");
            }
        }
        let page = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"target"}),
        )
        .await;
        let turns = &page["result"]["turns"];
        assert_eq!(turns.as_array().unwrap().len(), 1);
        assert_eq!(turns[0]["id"], "local");
        assert_eq!(turns[0]["items"][0], user);
        if content == text {
            assert_eq!(turns[0]["items"][1]["text"], "补回回答");
        } else {
            assert_eq!(turns[0], turn);
        }
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn startup_reclaims_only_expired_duplicate_exports() {
    use sha2::{Digest, Sha256};
    use std::fs;
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let history = root.path().join("宿主 data/history");
    let hash = |s: &str| codexly_service::encoding::encode_lower_hex(Sha256::digest(s));
    let key = hash("t");
    let legacy = history.join("task-attachments");
    let content = history.join(&key).join("content-attachments");
    let blob = hash("data");
    let identity = |name: &str| {
        format!(
            "history-{}",
            hash(&json!(["t", "text", "text/plain", name, 4, blob]).to_string())
        )
    };
    let export = |base: &Path, name: &str, bytes: &str, expired: bool| {
        for sub in ["references", "blobs", "exports"] {
            fs::create_dir_all(base.join(sub).join(&key)).unwrap();
        }
        let id = identity(name);
        let record = json!({"schemaVersion":1,"blobKey":blob,"attachment":{"id":id,"kind":"text","name":name,"size":4,"mediaType":"text/plain"}});
        fs::write(
            base.join("references").join(&key).join(hash(&id)),
            record.to_string(),
        )
        .unwrap();
        fs::write(base.join("blobs").join(&key).join(&blob), "data").unwrap();
        let path = base
            .join("exports")
            .join(&key)
            .join(format!("{}.txt", hash(&id)));
        fs::write(&path, bytes).unwrap();
        if expired {
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH)
                .unwrap();
        }
        path
    };
    let old = export(&legacy, "old.txt", "data", true);
    let duplicate = export(&content, "copy.txt", "data", true);
    let modified = export(&legacy, "edit.txt", "edit", true);
    let recent = export(&content, "new.txt", "data", false);
    let missing = export(&legacy, "missing.txt", "data", true);
    let reference = legacy
        .join("references")
        .join(&key)
        .join(missing.file_stem().unwrap());
    fs::remove_file(reference).unwrap();
    #[cfg(unix)]
    let outside = {
        let link = export(&legacy, "link.txt", "data", true);
        let outside = root.path().join("outside");
        fs::rename(&link, &outside).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        link
    };
    let mut peer = Peer::new(root.path());
    peer.agents(&db, "agents.list", json!({"cached":true}))
        .await;
    timeout(Duration::from_secs(3), async {
        while old.exists() || duplicate.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("过期且可重建的副本应被回收");
    assert_eq!(fs::read(modified).unwrap(), b"edit");
    assert_eq!(fs::read(recent).unwrap(), b"data");
    assert_eq!(fs::read(missing).unwrap(), b"data");
    #[cfg(unix)]
    assert!(outside.is_symlink());
    for base in [legacy, content] {
        assert_eq!(
            fs::read(base.join("blobs").join(&key).join(&blob)).unwrap(),
            b"data"
        );
    }
    db.call(
        "task.put",
        json!({"id":"t","provider":"codex","projectId":null,"cwd":root.path(),
        "title":"附件","pinned":false,"archived":false,"updatedAt":1,"status":"idle"}),
    )
    .await
    .unwrap();
    let reply = task_request(
        &mut peer,
        &db,
        root.path(),
        "temporary",
        "attachment.export",
        json!({"taskId":"t","attachmentId":identity("old.txt")}),
    )
    .await;
    assert_eq!(
        fs::read(reply["result"]["path"].as_str().unwrap()).unwrap(),
        b"data"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn history_cache_prunes_only_replayable_unlocked_generations_and_rebuilds() {
    use codexly_service::local_catalog::project_path;
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let history = base.join("history");
    let dir = |id: &str| {
        history.join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            id.as_bytes(),
        )))
    };
    register_peer(&base.join("agents"), "acp-custom", "load-text", true);
    let mut peer = Peer::new(root);
    for id in ["cold", "recent"] {
        db.call("task.put",json!({"id":id,"provider":"acp-custom","projectId":null,"cwd":root,"sessionId":if id=="cold" {"hidden-session"}else{"recent"},"title":"历史","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    }
    let generation = uuid::Uuid::new_v4().to_string();
    let filename = format!("{generation}.jsonl");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    for id in [
        "busy",
        "writer",
        "fork",
        "protected",
        "stale",
        "private",
        "broken",
        "cold",
        "recent",
    ] {
        let path = dir(id);
        std::fs::create_dir_all(&path).unwrap();
        let mut head = json!({"generation":generation,"end":0});
        if id == "fork" {
            head["forkPrefix"] = json!(1);
        }
        std::fs::write(path.join("current"), head.to_string()).unwrap();
        std::fs::write(path.join(&filename), []).unwrap();
        let mut policy = json!({"replayable":id!="private","accessedAt":now-5000,"protectUntil":0});
        if id == "cold" {
            policy["accessedAt"] = json!(now - 2000);
        }
        if id == "protected" {
            policy["protectUntil"] = json!(now + 30000);
        }
        if id == "broken" {
            policy["replayable"] = json!("true");
        }
        std::fs::write(path.join("cache-policy.json"), policy.to_string()).unwrap();
        std::fs::write(path.join(format!("{generation}.tmp")), b"tmp").unwrap();
    }
    let cold = dir("cold");
    let blob = cold.join("content-attachments/blobs/key");
    std::fs::create_dir_all(&blob).unwrap();
    std::fs::File::create(blob.join("body"))
        .unwrap()
        .set_len(256 * 1024 * 1024)
        .unwrap();
    std::fs::write(cold.join("keep.tmp"), "保留").unwrap();
    std::fs::create_dir_all(history.join("task-attachments")).unwrap();
    std::fs::write(history.join("task-attachments/user"), "用户附件").unwrap();
    for (id, kind) in [("busy", "history-cache"), ("writer", "history")] {
        let key = format!("{kind}:{}", project_path(&dir(id).canonicalize().unwrap()));
        assert_eq!(
            db.call(
                "acp.storage.claim",
                json!({"key":key,"owner":"other","pid":std::process::id(),"expectedOwner":null})
            )
            .await
            .unwrap(),
            true
        );
    }
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"recent","localOnly":true}),
    )
    .await;
    assert_eq!(page["result"]["turns"], json!([]));
    let policy: Value =
        serde_json::from_slice(&std::fs::read(dir("recent").join("cache-policy.json")).unwrap())
            .unwrap();
    assert!(policy["accessedAt"].as_u64().unwrap() >= now);
    let stale = format!(
        "history:{}",
        project_path(&dir("stale").canonicalize().unwrap())
    );
    loop {
        let frame = peer.read().await;
        let done = frame["operation"] == "acp.storage.release"
            && frame["payload"]["key"]
                .as_str()
                .unwrap()
                .ends_with("cache-maintenance");
        if frame["operation"] == "acp.storage.claim" && frame["payload"]["key"] == stale {
            std::fs::write(
                dir("stale").join("cache-policy.json"),
                json!({"replayable":false,"accessedAt":now}).to_string(),
            )
            .unwrap();
        }
        peer.send(db.acp_response(frame).await).await;
        if done {
            break;
        }
    }
    for id in [
        "busy",
        "writer",
        "fork",
        "protected",
        "stale",
        "private",
        "broken",
        "recent",
    ] {
        assert!(dir(id).join("current").exists(), "{id}");
        assert!(!dir(id).join("cache-evicted").exists(), "{id}");
    }
    let stale_policy: Value =
        serde_json::from_slice(&std::fs::read(dir("stale").join("cache-policy.json")).unwrap())
            .unwrap();
    assert_eq!(stale_policy["replayable"], false);
    assert!(cold.join("cache-evicted").exists());
    for name in [
        "current",
        &filename,
        &format!("{generation}.tmp"),
        "content-attachments",
    ] {
        assert!(!cold.join(name).exists(), "{name}");
    }
    assert!(cold.join("keep.tmp").exists());
    assert!(history.join("task-attachments/user").exists());
    let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"cold"})).await;
    assert_eq!(page["result"]["turns"][19]["id"], "acp:history:user-21");
    assert!(!cold.join("cache-evicted").exists());
    // 标记已发布但进程还没移除旧头就退出时，也必须重新加载。
    std::fs::write(cold.join("cache-evicted"), []).unwrap();
    let again = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"cold"})).await;
    assert_eq!(again["result"]["turns"], page["result"]["turns"]);
    assert!(!cold.join("cache-evicted").exists());
    assert_eq!(
        std::fs::read_to_string(base.join("agents/methods"))
            .unwrap()
            .matches("session/load")
            .count(),
        2
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn session_config_retained_views_share_one_live_session_and_close_on_last_release() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume", true);
    db.call("task.put",json!({"id":"bound","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let lease = |id: &str| json!({"taskId":"bound","leaseId":id});
    for id in ["a", "b"] {
        assert_eq!(
            task_request(&mut peer, &db, root, "temporary", "task.retain", lease(id)).await["result"],
            Value::Null
        );
    }
    let read = json!({"taskId":"bound"});
    let first = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        read.clone(),
    )
    .await;
    assert_eq!(first["result"][2]["currentValue"], false, "{first}");
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log(), "initialize\nsession/resume\n");
    let change = json!({"taskId":"bound","configId":"flag","value":true});
    let written = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.write",
        change,
    )
    .await;
    assert_eq!(written["result"][2]["currentValue"], true, "{written}");
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.release",
        lease("a"),
    )
    .await;
    let again = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        read.clone(),
    )
    .await;
    assert_eq!(again, written);
    assert_eq!(
        log(),
        "initialize\nsession/resume\nsession/set_config_option\n"
    );
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.release",
        lease("b"),
    )
    .await;
    assert_eq!(
        log(),
        "initialize\nsession/resume\nsession/set_config_option\nsession/close\n"
    );
    let after = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        read,
    )
    .await;
    assert_eq!(after, written);
    assert_eq!(log().matches("session/close").count(), 2);
    peer.finish(true).await;
}

#[tokio::test]
async fn session_rewind_commits_only_the_confirmed_last_turn() {
    use sha2::{Digest, Sha256};
    for suffix in [
        "load",
        "auto",
        "ok",
        "wrong",
        "missing",
        "malformed",
        "reject",
        "unsupported",
        "revoke",
        "after",
        "after-withdraw",
        "after-reject",
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        let engine = "acp-custom";
        register_peer(&agents, engine, &format!("resume-rewind-{suffix}"), true);
        db.call("task.put",json!({"id":"rw","provider":engine,"projectId":null,"cwd":root,"sessionId":"hidden-session","title":"回退","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        let lease = json!({"taskId":"rw","leaseId":"test"});
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            lease.clone(),
        )
        .await;
        let mut ids = Vec::new();
        for text in ["第一", "第二"] {
            let mut request = start(root, 2, "temporary");
            request["method"] = json!("prompt.start");
            request["params"] = json!({"taskId":"rw","input":{"text":text,"images":[],"files":[],"skills":[],"textAttachments":[]}});
            peer.send(request).await;
            loop {
                let f = peer.read().await;
                if f.get("catalogId").is_some() {
                    peer.send(db.acp_response(f).await).await;
                    continue;
                }
                assert!(f.get("error").is_none(), "{f}");
                if f["event"]["type"] == "turn.completed" {
                    let turn = &f["event"]["payload"]["turn"];
                    assert_eq!(turn["status"], "completed", "{turn}");
                    assert!(!turn.to_string().contains("private"));
                    ids.push(turn["id"].clone());
                    break;
                }
            }
        }
        if suffix == "auto" {
            std::fs::write(agents.join("methods.rewind"), []).unwrap();
            loop {
                let f = peer.read().await;
                if f.get("catalogId").is_some() {
                    peer.send(db.acp_response(f).await).await;
                    continue;
                }
                assert_eq!(f["event"]["type"], "task.notice", "{f}");
                break;
            }
            let page = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "task.read",
                json!({"taskId":"rw"}),
            )
            .await;
            let turns = page["result"]["turns"].as_array().unwrap();
            assert_eq!(turns.len(), 1, "{page}");
            assert_eq!(turns[0]["id"], ids[0]);
            assert!(
                !std::fs::read_to_string(agents.join("methods"))
                    .unwrap()
                    .contains("session/rewind")
            );
            task_request(&mut peer, &db, root, "temporary", "task.release", lease).await;
            peer.finish(true).await;
            continue;
        }
        let success = matches!(suffix, "load" | "ok" | "after");
        for (index, expected) in [(0, false), (1, success)] {
            let result = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.rewind",
                json!({"taskId":"rw","expectedTurnId":ids[index]}),
            )
            .await;
            assert_eq!(
                result["result"] == json!({}),
                expected,
                "{suffix}: {result}"
            );
        }
        let page = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.read",
            json!({"taskId":"rw","localOnly":true}),
        )
        .await;
        let turns = page["result"]["turns"].as_array().unwrap();
        assert_eq!(turns.len(), if success { 1 } else { 2 }, "{suffix}");
        assert_eq!(turns[0]["id"], ids[0]);
        let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"rw"));
        let head: Value = serde_json::from_slice(
            &std::fs::read(base.join("history").join(key).join("current")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            head["incomplete"] == true,
            matches!(suffix, "wrong" | "missing" | "malformed"),
            "{suffix}"
        );
        if suffix == "missing" {
            let replay = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "task.read",
                json!({"taskId":"rw"}),
            )
            .await;
            assert_eq!(replay["result"]["turns"].as_array().unwrap().len(), 1);
            assert_eq!(replay["result"]["turns"][0]["id"], ids[0]);
        }
        if success {
            let retry = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.rewind",
                json!({"taskId":"rw","expectedTurnId":ids[1]}),
            )
            .await;
            assert!(retry["error"].is_string());
        }
        let log = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert_eq!(
            log.lines().filter(|m| *m == "session/rewind").count(),
            usize::from(!matches!(suffix, "revoke" | "after-withdraw")),
            "{suffix} {log}"
        );
        task_request(&mut peer, &db, root, "temporary", "task.release", lease).await;
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn session_goal_control_requires_negotiation_and_allows_pause_before_resume_reply() {
    for mode in ["resume-goal", "resume-goal-disabled"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        register_peer(&agents, "acp-custom", mode, true);
        db.call("task.put",json!({"id":"goals","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"目标","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        use sha2::{Digest, Sha256};
        let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"goals"));
        let dir = root.join("宿主 data/history").join(key);
        std::fs::create_dir_all(&dir).unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        std::fs::write(dir.join(format!("{generation}.jsonl")), []).unwrap();
        std::fs::write(
            dir.join("current"),
            json!({"generation":generation,"end":0,"recent":[],"turnPending":false}).to_string(),
        )
        .unwrap();
        let mut peer = Peer::new(root);
        let lease = json!({"taskId":"goals","leaseId":"test"});
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            lease.clone(),
        )
        .await;
        let state = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.state.read",
            json!({"taskId":"goals"}),
        )
        .await;
        let state = &state["result"];
        assert!(state["configOptions"].is_array());
        let method = "session.goal.control";
        if mode == "resume-goal-disabled" {
            assert!(state.get("goalActions").is_none());
            let result = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                method,
                json!({"taskId":"goals","action":"pause"}),
            )
            .await;
            assert!(result.get("error").is_some());
        } else {
            assert_eq!(state["goalActions"], json!(["pause", "resume", "clear"]));
            assert_eq!(
                state["goal"],
                json!({"objective":"核对变更","status":"usage_limited","createdAt":"1970-01-01T00:00:00.000Z","updatedAt":"1970-01-01T00:00:01.234Z","tokenBudget":null,"tokensUsed":12,"timeUsedSeconds":2})
            );
            for action in ["unknown", "stop", "clear"] {
                assert!(
                    task_request(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        method,
                        json!({"taskId":"goals","action":action})
                    )
                    .await
                    .get("error")
                    .is_some()
                );
            }
            for (action, status) in [("resume", "active"), ("pause", "paused"), ("clear", "")] {
                let mut request = start(root, 4, "temporary");
                request["method"] = json!(method);
                request["params"] = json!({"taskId":"goals","action":action});
                peer.send(request).await;
                let mut result = None;
                let mut updated = None;
                let mut background = action == "clear";
                while result.is_none() || updated.is_none() || !background {
                    let frame = peer.read().await;
                    if frame.get("catalogId").is_some() {
                        peer.send(db.acp_response(frame).await).await;
                        continue;
                    }
                    if frame["id"] == 4 {
                        assert!(frame.get("error").is_none(), "{frame}");
                        result = Some(frame["result"].clone());
                    } else {
                        let e = &frame["event"];
                        match e["type"].as_str() {
                            Some("message.delta") => {
                                assert_eq!(e["payload"]["delta"], "自主执行");
                                background = true;
                                continue;
                            }
                            Some("item.started" | "item.completed") => continue,
                            Some("acp.background.updated") => {
                                if e["payload"]["completedAt"].is_string() {
                                    assert_eq!(action, "pause");
                                    background = true;
                                }
                                continue;
                            }
                            _ => (),
                        }
                        assert_eq!(frame["event"]["type"], "acp.session.updated", "{frame}");
                        assert_eq!(frame["event"]["taskId"], "goals");
                        updated = Some(frame["event"]["payload"]["state"]["goal"].clone());
                    }
                }
                let goal = updated.unwrap();
                if action == "clear" {
                    assert!(goal.is_null());
                    assert_eq!(result.unwrap(), json!({"cleared":true}));
                } else {
                    assert_eq!(goal["status"], status);
                    assert_eq!(result.unwrap(), json!({"goal":goal}));
                }
                let page = task_request(
                    &mut peer,
                    &db,
                    root,
                    "temporary",
                    "task.read",
                    json!({"taskId":"goals","localOnly":true}),
                )
                .await;
                assert_eq!(page["result"]["goal"], goal);
                assert_eq!(page["result"]["acpSession"]["goal"], goal);
                let turns = page["result"]["turns"].as_array().unwrap();
                assert_eq!(turns.len(), 1);
                assert_eq!(turns[0]["acpBackground"], true);
                assert_eq!(turns[0]["items"][0]["text"], "自主执行");
                assert_eq!(turns[0]["completedAt"].is_null(), action == "resume");
            }
        }
        task_request(&mut peer, &db, root, "temporary", "task.release", lease).await;
        let methods = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert_eq!(
            methods.matches("_session/goal").count(),
            if mode == "resume-goal" { 4 } else { 0 }
        );
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn session_config_live_updates_are_scoped_and_uncommitted_writes_drop_the_connection() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    db.call(
        "project.register",
        json!({"id":"p","name":"项目","path":root,"createdAt":"2026-12-21"}),
    )
    .await
    .unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-watch", true);
    db.call("task.put",json!({"id":"bound","provider":"acp-custom","projectId":"p","cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let params = json!({"taskId":"bound"});
    task_request(
        &mut peer,
        &db,
        root,
        "p",
        "task.retain",
        json!({"taskId":"bound","leaseId":"view"}),
    )
    .await;
    let method = "session.config.read";
    task_request(&mut peer, &db, root, "p", method, params.clone()).await;
    // 模拟端在 resume 回执之后才发送配置公告，下一次读取可能先到。只等待初始开关
    // 更新，错误回执和异常值仍由下方断言立即报告。
    let updated = timeout(Duration::from_secs(5), async {
        loop {
            let frame = task_request(&mut peer, &db, root, "p", method, params.clone()).await;
            if frame["result"][2]["currentValue"] != false {
                break frame;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("未收到当前会话的配置更新");
    assert_eq!(updated["result"][2]["currentValue"], true, "{updated}");
    let state = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "session.state.read",
        params.clone(),
    )
    .await;
    assert_eq!(
        state["result"],
        json!({"configOptions":updated["result"],"availableCommands":[{"name":"review","description":"test","input":{"hint":"file"}}],"updatedAt":"2026-12-23T00:00:00Z"}),
        "{state}"
    );
    let page = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "task.read",
        json!({"taskId":"bound","localOnly":true}),
    )
    .await;
    assert_eq!(
        page["result"]["contextUsage"],
        json!({"usedTokens":7,"contextWindow":null})
    );
    assert_eq!(page["result"]["acpSession"], state["result"]);
    let trigger = agents.join("methods.notice");
    std::fs::write(&trigger, []).unwrap();
    assert_eq!(
        peer.read_task_frame(&db).await,
        json!({"projectId":"p","event":{"provider":"acp-custom","type":"task.notice","taskId":"bound","payload":{"level":"info","code":"acp_notice","message":"空闲提醒","severity":"info"}}})
    );
    let page = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "task.read",
        json!({"taskId":"bound","localOnly":true}),
    )
    .await;
    assert_eq!(
        page["result"]["contextUsage"],
        json!({"usedTokens":11,"contextWindow":200})
    );
    std::fs::remove_file(trigger).unwrap();
    let dir = base.join("session-initialization");
    std::fs::create_dir_all(&dir).unwrap();
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"bound"));
    let lock = format!(
        "session:{}",
        codexly_service::local_catalog::project_path(&dir.canonicalize().unwrap().join(&key))
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":lock,"owner":"other","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    let failed = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "session.config.write",
        json!({"taskId":"bound","configId":"pick","value":"b"}),
    )
    .await;
    assert!(failed["error"].is_string());
    assert!(!dir.join(&key).exists());
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(
        log(),
        "initialize\nsession/resume\nsession/set_config_option\nsession/close\n"
    );
    let after = task_request(&mut peer, &db, root, "p", method, params).await;
    assert_eq!(after["result"][1]["currentValue"], "a");
    let page = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "task.read",
        json!({"taskId":"bound","localOnly":true}),
    )
    .await;
    assert_eq!(page["result"]["contextUsage"]["usedTokens"], 7);
    // 另一宿主停用登记后，复用前必须重新检查并回收原连接。
    register_peer(&agents, "acp-custom", "resume-watch", false);
    let denied = task_request(&mut peer, &db, root, "p", method, json!({"taskId":"bound"})).await;
    assert!(denied["error"].is_string());
    assert_eq!(log().matches("session/close").count(), 2);
    register_peer(&agents, "acp-custom", "resume", true);
    let reopened = task_request(&mut peer, &db, root, "p", method, json!({"taskId":"bound"})).await;
    assert_eq!(reopened["result"][2]["currentValue"], false);
    let closed = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "project.release",
        json!({"projectId":"p"}),
    )
    .await;
    assert_eq!(closed["result"], "p");
    assert_eq!(log().matches("session/close").count(), 3);
    peer.finish(true).await;
}

#[tokio::test]
async fn session_config_cancel_live_write_keeps_host_responsive_and_reopens() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume-hold", true);
    db.call("task.put",json!({"id":"bound","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"取消","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let lease = json!({"taskId":"bound","leaseId":"v"});
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.retain",
        lease.clone(),
    )
    .await;
    let params = json!({"taskId":"bound"});
    let method = "session.config.read";
    let before = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert_eq!(before["result"][2]["currentValue"], false);
    let mut request = start(root, 2, "temporary");
    request["method"] = json!("session.config.write");
    request["params"] = json!({"taskId":"bound","configId":"flag","value":true});
    peer.send(request).await;
    for _ in 0..2 {
        let frame = peer.read_task_frame(&db).await;
        assert_eq!(frame["operation"], "task.read");
        peer.send(db.acp_response(frame).await).await;
    }
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
    timeout(Duration::from_secs(5), async {
        while !log().contains("session/set_config_option") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.send(json!({"id":3,"method":"agents.progress"})).await;
    assert_eq!(peer.read_task_frame(&db).await["id"], 3);
    peer.send(json!({"cancelId":2})).await;
    assert_eq!(
        peer.read_task_frame(&db).await,
        json!({"id":2,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    assert_eq!(
        task_request(&mut peer, &db, root, "temporary", method, params).await,
        before
    );
    assert_eq!(log().matches("session/resume").count(), 2);
    task_request(&mut peer, &db, root, "temporary", "task.release", lease).await;
    peer.finish(true).await;
}

#[tokio::test]
async fn detached_sessions_without_close_reuse_and_evict_only_idle_bindings() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume-warm", true);
    register_peer(&agents, "codex", "resume-first", true);
    let mut peer = Peer::new(root);
    let lease = |n| json!({"taskId":format!("t{n}"),"leaseId":"v"});
    let task = |n| json!({"taskId":format!("t{n}")});
    let resumes = || {
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/resume")
            .count()
    };
    for n in 0..9 {
        let id = format!("t{n}");
        db.call("task.put",json!({"id":id,"provider":"acp-custom","projectId":null,"cwd":root,"sessionId":id,"title":"订阅","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        task_request(&mut peer, &db, root, "temporary", "task.retain", lease(n)).await;
        let reply = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            task(n),
        )
        .await;
        assert!(reply["result"].is_array(), "{reply}");
        if n == 1 {
            for expected in ["unsubscribed", "notLoaded"] {
                let reply = task_request(
                    &mut peer,
                    &db,
                    root,
                    "temporary",
                    "session.unsubscribe",
                    task(n),
                )
                .await;
                assert_eq!(reply["result"]["status"], expected);
            }
            let reply = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.config.read",
                task(n),
            )
            .await;
            assert!(reply["result"].is_array());
            assert_eq!(resumes(), 2);
        }
        if n == 1 || n == 2 {
            task_request(&mut peer, &db, root, "temporary", "task.release", lease(n)).await;
        }
    }
    // t0 始终订阅，t1 最早退订，应只有 t1 在再次访问时需要恢复。
    for (n, expected) in [(0, 9), (8, 9), (2, 9), (1, 10)] {
        task_request(&mut peer, &db, root, "temporary", "task.retain", lease(n)).await;
        let reply = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            task(n),
        )
        .await;
        assert!(reply["result"].is_array(), "{reply}");
        assert_eq!(resumes(), expected, "t{n}");
    }
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("session/close")
    );
    // 已满时新建 Codex 也必须能回收空闲名额，不能关闭刚创建、尚无历史的会话。
    task_request(&mut peer, &db, root, "temporary", "task.release", lease(0)).await;
    db.call("task.put",json!({"id":"new","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"新建","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let page = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.state.read",
        json!({"taskId":"new"}),
    )
    .await;
    assert!(page["result"]["configOptions"].is_array(), "{page}");
    peer.finish(true).await;
}

#[tokio::test]
async fn session_config_shares_a_negotiated_process_beyond_eight_subscriptions() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume-cap", true);
    let mut peer = Peer::new(root);
    let lease = |n| json!({"taskId":format!("t{n}"),"leaseId":"v"});
    let method = "session.config.read";
    for n in 0..9 {
        let id = format!("t{n}");
        db.call("task.put",json!({"id":id,"provider":"acp-custom","projectId":null,"cwd":root,"sessionId":id,"title":"订阅","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        task_request(&mut peer, &db, root, "temporary", "task.retain", lease(n)).await;
        let page = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            method,
            json!({"taskId":id}),
        )
        .await;
        assert!(page["result"].is_array(), "{page}");
    }
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
    // 同一工作区已经协商单会话关闭，第九个订阅不应再启动一次 Agent。
    assert_eq!(log().matches("initialize").count(), 1);
    assert_eq!(log().matches("session/close").count(), 0);
    task_request(&mut peer, &db, root, "temporary", "task.release", lease(0)).await;
    for _ in 0..2 {
        let page = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            method,
            json!({"taskId":"t8"}),
        )
        .await;
        assert!(page["result"].is_array());
    }
    assert_eq!(log().matches("session/resume").count(), 9);
    assert_eq!(log().matches("initialize").count(), 1);
    for n in 1..9 {
        task_request(&mut peer, &db, root, "temporary", "task.release", lease(n)).await;
    }
    assert_eq!(log().matches("session/close").count(), 9);
    peer.finish(true).await;
}

#[tokio::test]
async fn session_state_recovers_pending_binding_and_frozen_defaults_after_failure() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-config-error", true);
    let mut peer = Peer::new(root);
    let task = json!({"id":"first","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"已有","pinned":false,"archived":false,"updatedAt":1.0,"status":"idle"});
    db.call("task.put", task.clone()).await.unwrap();
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"first"));
    let journal = base.join("session-initialization");
    std::fs::create_dir_all(&journal).unwrap();
    let file = journal.join(format!("{key}.json"));
    let mut record = json!({"version":1,"taskId":"first","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","phase":"pending","settings":{"version":1,"configured":true,"values":{"pick":"b","effort":"high"}}});
    let params = json!({"taskId":"first"});
    let method = "session.state.read";
    let read_task = || db.call("task.read", json!({"id":"first"}));
    let read_record = || serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap();
    record["settings"]["configured"] = json!("invalid");
    std::fs::write(&file, record.to_string()).unwrap();
    assert!(
        task_request(&mut peer, &db, root, "temporary", method, params.clone()).await["error"]
            .is_string()
    );
    assert_eq!(read_task().await.unwrap(), task);
    assert!(!agents.join("methods").exists());
    record["settings"]["configured"] = json!(true);
    std::fs::write(&file, record.to_string()).unwrap();
    let lock = format!(
        "session:{}",
        codexly_service::local_catalog::project_path(&journal.canonicalize().unwrap().join(&key))
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":lock,"owner":"other","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    assert!(
        task_request(&mut peer, &db, root, "temporary", method, params.clone()).await["error"]
            .is_string()
    );
    assert_eq!(read_task().await.unwrap(), task);
    assert!(!agents.join("methods").exists());
    assert_eq!(
        db.call("acp.storage.release", json!({"key":lock,"owner":"other"}))
            .await
            .unwrap(),
        true
    );
    assert!(
        task_request(&mut peer, &db, root, "temporary", method, params.clone()).await["error"]
            .is_string()
    );
    let mut bound = task;
    bound["sessionId"] = json!("hidden-session");
    assert_eq!(read_task().await.unwrap(), bound);
    assert_eq!(read_record(), record);
    register_peer(&agents, "acp-custom", "resume", true);
    let page = task_request(&mut peer, &db, root, "temporary", method, params).await;
    assert_eq!(
        page["result"]["configOptions"][0]["currentValue"], "high",
        "{page}"
    );
    let done = read_record();
    assert_eq!(done["phase"], "done");
    assert_eq!(done["configuration"]["pick"], "b");
    assert_eq!(done["configuration"]["effort"], "high");
    assert!(done.get("settings").is_none());
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("session/new")
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn session_config_pending_codex_keeps_unsent_settings_and_rejects_stale_defaults() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "codex", "resume", true);
    let mut peer = Peer::new(root);
    db.call("task.put",json!({"id":"first","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"first"));
    let journal = base.join("session-initialization");
    std::fs::create_dir_all(&journal).unwrap();
    let file = journal.join(format!("{key}.json"));
    let mut record = json!({"version":1,"taskId":"first","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","phase":"pending","firstPromptUnsent":true,"settings":{"version":1,"configured":true,"values":{"model":"gone"}}});
    std::fs::write(&file, record.to_string()).unwrap();
    let params = json!({"taskId":"first"});
    let method = "session.config.read";
    let failed = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert!(failed["error"].is_string(), "{failed}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), record.to_string());
    record["settings"]["values"]["model"] = json!("beta");
    std::fs::write(&file, record.to_string()).unwrap();
    for _ in 0..2 {
        let page = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
        assert_eq!(page["result"][0]["currentValue"], "beta", "{page}");
    }
    let done: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(done["phase"], "done");
    assert_eq!(done["firstPromptUnsent"], true);
    assert_eq!(done["settings"], record["settings"]);
    peer.finish(true).await;
}

#[tokio::test]
async fn session_state_first_creation_freezes_defaults_binds_and_resumes_once() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-first", true);
    let settings = base.join("settings");
    std::fs::create_dir_all(&settings).unwrap();
    std::fs::write(
        settings.join("acp-custom.json"),
        json!({"version":1,"configured":true,"values":{"pick":"b","effort":"high"}}).to_string(),
    )
    .unwrap();
    let mut peer = Peer::new(root);
    let task = json!({"id":"new","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1.0,"status":"idle"});
    db.call("task.put", task.clone()).await.unwrap();
    let params = json!({"taskId":"new"});
    let page = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.state.read",
        params.clone(),
    )
    .await;
    assert_eq!(
        page["result"]["availableCommands"],
        json!([{"name":"review","description":"test"}]),
        "{page}"
    );
    assert_eq!(page["result"]["configOptions"][0]["currentValue"], "high");
    let mut expected = task;
    expected["sessionId"] = json!("hidden-session");
    assert_eq!(
        db.call("task.read", json!({"id":"new"})).await.unwrap(),
        expected
    );
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"new"));
    let file = base
        .join("session-initialization")
        .join(format!("{key}.json"));
    let done: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    assert_eq!(done["phase"], "done");
    assert_eq!(done["configuration"]["pick"], "b");
    assert!(done.get("settings").is_none());
    let options = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        params,
    )
    .await;
    assert_eq!(options["result"], page["result"]["configOptions"]);
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("session/new").count(), 1);
    assert_eq!(log.matches("session/resume").count(), 1);
    assert_eq!(log.matches("session/close").count(), 2);
    peer.finish(true).await;
}

#[tokio::test]
async fn session_state_first_creation_retries_only_auth_rejection_after_restart() {
    for (mode, retry) in [("resume-lost", false), ("resume-auth", true)] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");

        db.call("task.put",json!({"id":"new","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        for attempt in [mode, "resume-first"] {
            register_peer(&agents, "acp-custom", attempt, true);
            let mut peer = Peer::new(root);
            let reply = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.state.read",
                json!({"taskId":"new"}),
            )
            .await;
            if retry && attempt == "resume-first" {
                assert!(reply["result"]["configOptions"].is_array(), "{reply}");
            } else {
                assert!(reply["error"].is_string(), "{reply}");
                assert!(!reply.to_string().contains("not signed in"));
            }
            peer.finish(true).await;
        }
        assert_eq!(
            std::fs::read_to_string(agents.join("methods"))
                .unwrap()
                .matches("session/new")
                .count(),
            if retry { 2 } else { 1 }
        );
        assert_eq!(
            db.call("task.read", json!({"id":"new"})).await.unwrap()["sessionId"],
            if retry {
                json!("hidden-session")
            } else {
                Value::Null
            }
        );
    }
}

#[tokio::test]
async fn session_state_first_creation_cancel_quarantines_late_session() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-late", true);
    db.call("task.put",json!({"id":"new","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let mut req = start(root, 1, "temporary");
    req["method"] = json!("session.state.read");
    req["params"] = json!({"taskId":"new"});
    peer.send(req).await;
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap_or_default();
    timeout(Duration::from_secs(8),async {
        while !log().contains("session/new") {
            tokio::select! {
                _=peer.output.fill_buf()=>{let frame=peer.read().await;assert!(frame["catalogId"].is_number(),"{frame}");peer.send(db.acp_response(frame).await).await;}
                _=tokio::time::sleep(Duration::from_millis(20))=>{}
            }
        }
    }).await.unwrap();
    peer.send(json!({"cancelId":1})).await;
    peer.send(json!({"id":2,"method":"agents.progress"})).await;
    assert_eq!(peer.read().await["id"], 2);
    std::fs::write(agents.join("methods.release"), []).unwrap();
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert!(frame["error"].is_string());
            break;
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert!(db.call("task.read", json!({"id":"new"})).await.unwrap()["sessionId"].is_null());
    assert_eq!(
        db.call(
            "acp.session.background.list",
            json!({"engine":"acp-custom"})
        )
        .await
        .unwrap(),
        json!(["hidden-session"])
    );
    assert!(log().ends_with("session/close\n"));
    assert_eq!(
        std::fs::read_dir(base.join("session-initialization"))
            .unwrap()
            .count(),
        0
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn session_config_first_creation_retries_original_defaults_without_recreating() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-config-error", true);
    let settings = base.join("settings");
    std::fs::create_dir_all(&settings).unwrap();
    let defaults = settings.join("acp-custom.json");
    std::fs::write(
        &defaults,
        json!({"version":1,"configured":true,"values":{"pick":"b"}}).to_string(),
    )
    .unwrap();
    db.call("task.put",json!({"id":"new","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let failed = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        json!({"taskId":"new"}),
    )
    .await;
    assert!(failed["error"].is_string());
    peer.finish(true).await;
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"new"));
    let file = base
        .join("session-initialization")
        .join(format!("{key}.json"));
    let read = || serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(read()["phase"], "pending");
    assert_eq!(read()["settings"]["values"]["pick"], "b");
    assert_eq!(
        db.call("task.read", json!({"id":"new"})).await.unwrap()["sessionId"],
        "hidden-session"
    );
    std::fs::write(
        defaults,
        json!({"version":1,"configured":true,"values":{"pick":"a"}}).to_string(),
    )
    .unwrap();
    register_peer(&agents, "acp-custom", "resume", true);
    let mut peer = Peer::new(root);
    let page = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.write",
        json!({"taskId":"new","configId":"flag","value":true}),
    )
    .await;
    assert_eq!(page["result"][1]["currentValue"], "b", "{page}");
    assert_eq!(read()["phase"], "done");
    assert_eq!(read()["configuration"]["flag"], true);
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/new")
            .count(),
        1
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn text_turn_streams_and_commits_before_completion() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume-first", true);
    let mut peer = Peer::new(root);
    db.call("task.put",json!({"id":"chat","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let input = json!({"text":"你好","skills":[],"files":[],"images":[],"textAttachments":[]});
    let mut params = json!({"taskId":"chat","input":input,"options":{"approvalPolicy":"on-request","approvalsReviewer":"user","model":"a","reasoningEffort":"","sandboxMode":"workspace-write"}});
    params["input"]["files"] = json!([{"path":"private"}]);
    assert!(
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "turn.start",
            params.clone()
        )
        .await["error"]
            .is_string()
    );
    assert!(!agents.join("methods").exists());
    params["input"] = input.clone();
    params["input"]["textAttachments"] = json!([{"name":"资料.txt","text":"附件原文🌱"}]);
    let folder = root.join("目录 #1");
    std::fs::create_dir(&folder).unwrap();
    let folder = codexly_service::local_catalog::project_path(&folder.canonicalize().unwrap());
    params["input"]["directories"] = json!([{"name":"目录 #1","path":folder}]);
    let png = root.join("图片 #1");
    let pdf = root.join("上传文件");
    let image = b"\x89PNG\r\n\x1a\n";
    std::fs::write(&png, image).unwrap();
    std::fs::write(&pdf, b"%PDF-fixture").unwrap();
    params["input"]["images"] = json!([{"path":png,"mediaType":"image/png","detail":"auto"}]);
    params["input"]["files"] =
        json!([{"path":pdf,"name":"示例.pdf","mediaType":"application/pdf"}]);
    // 目录拒绝进入 active 时不能发送，重试也不能被未发送的回合标记阻塞。
    let mut rejected = start(root, 1, "temporary");
    rejected["method"] = json!("turn.start");
    rejected["params"] = params.clone();
    peer.send(rejected).await;
    let mut refused = false;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert!(frame["error"].is_string(), "{frame}");
            break;
        }
        if frame["operation"] == "task.patch" && frame["payload"]["status"] == "active" {
            refused = true;
            peer.send(json!({"catalogId":frame["catalogId"],"error":"busy"}))
                .await;
        } else {
            peer.send(db.acp_response(frame).await).await;
        }
    }
    assert!(refused);
    use sha2::{Digest, Sha256};
    let history = root
        .join("宿主 data/history")
        .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            b"chat",
        )));
    assert!(!history.join("content-attachments").exists());
    assert!(
        std::fs::read_dir(&history)
            .unwrap()
            .all(|e| !e.unwrap().path().is_dir())
    );
    let policy = history.join("cache-policy.json");
    std::fs::write(
        &policy,
        json!({"replayable":true,"accessedAt":1}).to_string(),
    )
    .unwrap();
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("session/prompt")
    );
    let invalid = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "prompt.stop",
        json!({"idempotencyKey":"🌱".repeat(65)}),
    )
    .await;
    assert_eq!(invalid["error"], "ACP_HOST_REQUEST_FAILED");
    let stop = json!({"idempotencyKey":"before"});
    for _ in 0..2 {
        let stopped = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "prompt.stop",
            stop.clone(),
        )
        .await;
        assert_eq!(stopped["result"], json!({}));
    }
    let mut early = start(root, 12, "temporary");
    early["method"] = json!("prompt.start");
    early["params"] = json!({"taskId":"chat","input":input,"idempotencyKey":"before"});
    peer.send(early.clone()).await;
    assert_eq!(
        peer.read().await,
        json!({"id":12,"error":"ACP_HOST_PROMPT_NOT_SUBMITTED"})
    );
    early["params"]["idempotencyKey"] = json!("starting");
    peer.send(early).await;
    let lookup = peer.read().await;
    assert_eq!(lookup["operation"], "task.read");
    let mut stop = start(root, 13, "temporary");
    stop["method"] = json!("prompt.stop");
    stop["params"] = json!({"idempotencyKey":"starting"});
    peer.send(stop).await;
    assert_eq!(peer.read().await, json!({"id":13,"result":{}}));
    assert_eq!(
        peer.read().await,
        json!({"id":12,"error":"ACP_HOST_PROMPT_NOT_SUBMITTED"})
    );
    peer.send(db.acp_response(lookup).await).await;
    for (method, mode, expected) in [
        ("turn.start", "resume-first", "completed"),
        ("prompt.start", "resume-cancelled", "interrupted"),
        ("prompt.start", "resume-stall", "interrupted"),
        ("prompt.start", "resume-prompt-error", "failed"),
    ] {
        if method == "prompt.start" {
            register_peer(&agents, "acp-custom", mode, true);
            if mode == "resume-cancelled" {
                std::fs::write(&png, image).unwrap();
                let mut unsupported = input.clone();
                unsupported["images"] = params["input"]["images"].clone();
                let rejected = task_request(
                    &mut peer,
                    &db,
                    root,
                    "temporary",
                    "prompt.start",
                    json!({"taskId":"chat","input":unsupported}),
                )
                .await;
                assert!(rejected.get("error").is_some(), "{rejected}");
            }
            params = json!({"taskId":"chat","input":input,"idempotencyKey":mode});
        }
        let mut request = start(root, 1, "temporary");
        request["method"] = json!(method);
        request["params"] = params.clone();
        peer.send(request.clone()).await;
        let mut pending = Value::Null;
        let mut settled = false;
        let mut answered = false;
        let mut form_resolved = false;
        let mut url = Value::Null;
        let mut duplicate_rejected = false;
        let mut interrupted_at = None;
        let mut acknowledged = false;
        let mut running = Value::Null;
        let mut child_deltas = String::new();
        let mut child_answer = Value::Null;
        let mut child_requests = Vec::new();
        let mut notices = vec![];
        let mut deltas = String::new();
        let mut summary = String::new();
        let mut output = Value::Null;
        let mut tools = Vec::new();
        let mut plans = Vec::new();
        let mut usage = Vec::new();
        let completed = loop {
            let f = peer.read_with_timeout(9).await;
            assert!(!f.to_string().contains("iVBORw0KGgo="));
            assert!(!f.to_string().contains("file:///"));
            assert!(!f.to_string().contains("附件原文"));
            assert!(!f.to_string().contains("secret-42"));
            assert!(!f.to_string().contains("private-url-key"));
            assert!(!f.to_string().contains("日志") && !f.to_string().contains("第二段"));
            assert!(!f.to_string().contains("\"private\""), "{f}");
            if f.get("catalogId").is_some() {
                if f["operation"] == "task.patch" && f["payload"]["status"] == "active" {
                    let mut duplicate = request.clone();
                    duplicate["id"] = json!(3);
                    peer.send(duplicate).await;
                    // 缓存维护可在任何回执间发起目录请求，先处理它，仍要求重复提交被拒绝。
                    let mut reply = peer.read().await;
                    while reply.get("catalogId").is_some() {
                        peer.send(db.acp_response(reply).await).await;
                        reply = peer.read().await;
                    }
                    assert_eq!(reply, json!({"id":3,"error":"ACP_HOST_REQUEST_FAILED"}));
                }
                peer.send(db.acp_response(f).await).await;
                continue;
            }
            if f["id"] == 8 {
                assert_eq!(f["error"], "PENDING_REQUEST_EXPIRED");
                duplicate_rejected = true;
                continue;
            }
            if f["id"] == 14 || f["id"] == 25 {
                assert_eq!(f["result"]["status"], "resolved");
                continue;
            }
            if f["id"] == 7 {
                if mode == "resume-first" {
                    assert_eq!(f["result"]["status"], "resolved");
                } else if mode == "resume-cancelled" {
                    assert_eq!(f["result"], json!({}));
                } else {
                    assert_eq!(f.get("result"), Some(&Value::Null));
                }
                answered = true;
                continue;
            }
            if f.get("id").is_some() {
                assert_eq!(f["result"]["status"], "running", "{f}");
                assert!(!acknowledged);
                acknowledged = true;
                assert_eq!(f["result"], running);
                continue;
            }
            assert_eq!(f["projectId"], "temporary");
            let e = &f["event"];
            if e["type"] == "message.delta" || e["type"] == "reasoning.delta" {
                assert!(acknowledged);
            }
            assert_eq!(e["taskId"], "chat");
            if e["itemId"]
                .as_str()
                .is_some_and(|s| s.starts_with("acp:child:"))
            {
                if e["type"].as_str().unwrap().starts_with("pending_request.") {
                    let q = &e["payload"]["request"];
                    child_requests.push((q["type"].clone(), q["status"].clone()));
                    if q["type"] == "tool_approval" {
                        assert_eq!(q["acpSubagent"], json!({"sessionId":"子:1","title":"检查"}));
                        assert_eq!(q["itemId"], "acp:child:%E5%AD%90%3A1:acp:tool:edit");
                        assert_eq!(q["toolName"], "子工具");
                        if q["status"] == "pending" {
                            let mut answer = start(root, 25, "temporary");
                            answer["method"] = json!("request.resolve");
                            answer["params"] = json!({"projectId":"temporary","taskId":"chat","turnId":running["id"],"itemId":q["itemId"],"type":q["type"],"requestId":q["requestId"],"resolution":{"decision":"allow"}});
                            child_answer = answer;
                        }
                    } else {
                        assert_eq!(
                            q["acpSubagent"],
                            json!({"sessionId":"nested","title":"分析"})
                        );
                        assert_eq!(q["itemId"], "acp:child:nested:acp:tool:edit");
                        assert_eq!(q["serverName"], "分析");
                        if q["status"] == "expired" {
                            // 下级取消不能清除父级的同名审批，也不能用根工具 ID 代答。
                            assert!(!child_answer.is_null());
                            let mut wrong = child_answer.clone();
                            wrong["params"]["itemId"] = json!("acp:tool:edit");
                            peer.send(wrong).await;
                            assert_eq!(peer.read().await["error"], "ACP_HOST_REQUEST_FAILED");
                            peer.send(child_answer.take()).await;
                        }
                    }
                }
                if e["type"] == "message.delta" {
                    child_deltas.push_str(e["payload"]["delta"].as_str().unwrap());
                }
                continue;
            }
            match e["type"].as_str().unwrap() {
                "usage.updated" | "plan.updated" => {
                    assert!(acknowledged);
                    assert_eq!(e["turnId"], running["id"]);
                    if e["type"] == "usage.updated" {
                        usage.push(e["payload"].clone());
                    } else {
                        plans.push(e["payload"]["plan"].clone());
                    }
                }
                "pending_request.created" if e["payload"]["request"]["mode"] == "url" => {
                    url = e["payload"]["request"].clone();
                    assert_eq!(url["url"], "https://example.invalid/confirm");
                    assert_eq!(url["status"], "pending");
                    let mut answer = start(root, 15, "temporary");
                    answer["method"] = json!("request.resolve");
                    answer["params"] = json!({"projectId":"temporary","taskId":"chat","turnId":running["id"],"itemId":url["itemId"],"type":url["type"],"requestId":url["requestId"],"resolution":{"action":"accept","content":{"code":"invalid"}}});
                    peer.send(answer.clone()).await;
                    assert_eq!(peer.read().await["error"], "ACP_HOST_REQUEST_FAILED");
                    answer["params"]["resolution"]["content"] = json!({});
                    peer.send(answer).await;
                    url["status"] = json!("resolved");
                    url["externalStatus"] = json!("opened");
                    let opened = peer.read().await;
                    assert_eq!(opened["event"]["type"], "pending_request.resolved");
                    assert_eq!(opened["event"]["payload"]["request"], url);
                    assert_eq!(peer.read().await["result"], url);
                }
                "pending_request.created"
                    if e["payload"]["request"]["type"] == "mcp_elicitation" =>
                {
                    let form = &e["payload"]["request"];
                    assert_eq!(form["codexAsyncQuestion"], true);
                    assert_eq!(form["serverName"], "fixture");
                    assert_eq!(form["itemId"], "acp:tool:cmd");
                    let snapshot = task_request(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        "task.read",
                        json!({"taskId":"chat"}),
                    )
                    .await;
                    assert_eq!(snapshot["result"]["pendingRequests"], json!([form]));
                    let mut answer = start(root, 14, "temporary");
                    answer["method"] = json!("request.resolve");
                    answer["params"] = json!({"projectId":"temporary","taskId":"chat","turnId":running["id"],"itemId":form["itemId"],"type":form["type"],"requestId":form["requestId"],"resolution":{"action":"accept","content":{"code":"invalid"}}});
                    peer.send(answer.clone()).await;
                    assert_eq!(peer.read().await["error"], "ACP_HOST_REQUEST_FAILED");
                    answer["params"]["resolution"]["content"]["code"] = json!("secret-42");
                    peer.send(answer).await;
                }
                "pending_request.resolved"
                    if e["payload"]["request"]["type"] == "mcp_elicitation" =>
                {
                    assert!(!form_resolved);
                    form_resolved = true;
                }
                "pending_request.created" => {
                    pending = e["payload"]["request"].clone();
                    assert_eq!(pending["turnId"], running["id"]);
                    assert_eq!(pending["itemId"], "acp:tool:cmd");
                    assert_eq!(pending["acpOptions"][1]["optionId"], "once-原始");
                    assert_eq!(pending["availableDecisions"], json!(["allow", "deny"]));
                    // 审批未答复时重开任务，订阅与快照都必须先于 Agent 的最终响应返回。
                    let lease = json!({"taskId":"chat","leaseId":"another-view"});
                    let retained = task_request(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        "task.retain",
                        lease.clone(),
                    )
                    .await;
                    assert_eq!(retained.get("result"), Some(&Value::Null));
                    let busy = task_request(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        "session.unsubscribe",
                        json!({"taskId":"chat"}),
                    )
                    .await;
                    assert_eq!(busy["result"], json!({"taskId":"chat","status":"busy"}));
                    if mode == "resume-first" {
                        let mut read = start(root, 6, "temporary");
                        read["method"] = json!("task.read");
                        read["params"] = json!({"taskId":"chat"});
                        peer.send(read).await;
                        let lookup = peer.read().await;
                        assert_eq!(lookup["operation"], "task.read");
                        peer.send(json!({"cancelId":6})).await;
                        assert_eq!(
                            peer.read().await,
                            json!({"id":6,"error":"ACP_HOST_REQUEST_FAILED"})
                        );
                        peer.send(db.acp_response(lookup).await).await;
                    }
                    let snapshot = task_request(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        "task.read",
                        json!({"taskId":"chat"}),
                    )
                    .await;
                    assert_eq!(snapshot["snapshotProjectId"], "temporary");
                    let page = &snapshot["result"];
                    assert_eq!(page["status"], "running");
                    assert_eq!(
                        page["plan"],
                        json!({"explanation":null,"steps":[{"text":"审批","status":"in_progress"}]})
                    );
                    assert_eq!(page["acpSession"]["availableCommands"][0]["name"], "review");
                    assert_eq!(page["acpSession"]["foreground"], "running");
                    let state = task_request(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        "session.state.read",
                        json!({"taskId":"chat"}),
                    )
                    .await;
                    assert_eq!(state["result"], page["acpSession"]);
                    let config = task_request(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        "session.config.read",
                        json!({"taskId":"chat"}),
                    )
                    .await;
                    assert_eq!(config["result"], state["result"]["configOptions"]);
                    assert_eq!(config["result"][1]["currentValue"], "a");
                    let mut duplicate = request.clone();
                    duplicate["id"] = json!(9);
                    peer.send(duplicate).await;
                    assert_eq!(
                        peer.read().await,
                        json!({"id":9,"error":"ACP_HOST_REQUEST_FAILED"})
                    );
                    assert_eq!(page["writeAccess"], "writable");
                    assert_eq!(
                        page["contextUsage"],
                        json!({"usedTokens":20,"contextWindow":100})
                    );
                    assert_eq!(page["pendingRequests"], json!([pending]));
                    let turns = page["turns"].as_array().unwrap();
                    assert_eq!(
                        turns.len(),
                        match mode {
                            "resume-first" => 1,
                            "resume-cancelled" => 3,
                            _ => 4,
                        }
                    );
                    let current = turns.last().unwrap();
                    assert_eq!(current["id"], running["id"]);
                    assert_eq!(current["status"], "running");
                    assert_eq!(current["items"][0]["text"], "你好");
                    assert_eq!(current["items"][1]["summary"], "摘要");
                    assert_eq!(current["items"][5]["text"], "🙂尾");
                    assert_eq!(current["items"][6]["name"], "Tool");
                    assert_eq!(current["items"][7]["liveOutputId"], output);
                    assert!(!snapshot.to_string().contains("日志"));
                    if mode != "resume-first" {
                        let released =
                            task_request(&mut peer, &db, root, "temporary", "task.release", lease)
                                .await;
                        assert_eq!(released.get("result"), Some(&Value::Null));
                    }
                    let mut action = start(root, 7, "temporary");
                    if mode == "resume-cancelled" {
                        let foreign = task_request(
                            &mut peer,
                            &db,
                            root,
                            "foreign",
                            "prompt.stop",
                            json!({"idempotencyKey":mode}),
                        )
                        .await;
                        assert_eq!(foreign["result"], json!({}));
                    }
                    if mode == "resume-first" {
                        action["method"] = json!("request.resolve");
                        action["params"] = json!({"requestId":pending["requestId"],"turnId":running["id"],"itemId":pending["itemId"],"projectId":"temporary","taskId":"chat","type":"tool_approval","resolution":{"decision":"deny","optionId":"once-原始"}});
                        peer.send(action.clone()).await;
                        assert_eq!(peer.read().await["error"], "ACP_HOST_REQUEST_FAILED");
                        action["params"]["resolution"] = json!({"decision":"allow"});
                        let mut mismatch = action.clone();
                        mismatch["params"]["itemId"] = json!("acp:tool:other");
                        peer.send(mismatch).await;
                        assert_eq!(peer.read().await["error"], "ACP_HOST_REQUEST_FAILED");
                    } else {
                        action["method"] = json!("turn.interrupt");
                        action["params"] = json!({"taskId":"chat","turnId":"stale"});
                        let stale = task_request(
                            &mut peer,
                            &db,
                            root,
                            "temporary",
                            "turn.interrupt",
                            action["params"].clone(),
                        )
                        .await;
                        assert_eq!(stale.get("result"), Some(&Value::Null));
                        action["params"]["turnId"] = running["id"].clone();
                        if mode == "resume-cancelled" {
                            action["method"] = json!("prompt.stop");
                            action["params"] = json!({"idempotencyKey":mode});
                        }
                        interrupted_at = Some(std::time::Instant::now());
                    }
                    peer.send(action.clone()).await;
                    if mode == "resume-first" {
                        action["id"] = json!(8);
                        peer.send(action).await;
                    }
                }
                "pending_request.resolved" | "pending_request.expired" => {
                    assert!(!settled);
                    settled = true;
                    pending["status"] = json!(if mode == "resume-first" {
                        "resolved"
                    } else {
                        "expired"
                    });
                    assert_eq!(e["payload"]["request"], pending);
                }
                "turn.started" => running = e["payload"]["turn"].clone(),
                "task.notice" => {
                    assert_eq!(
                        e["payload"],
                        json!({"code":"acp_notice","level":"info","severity":"warning","message":"提醒","description":"切换上下文"})
                    );
                    assert!(e.get("turnId").is_none());
                    notices.push(e["type"].clone());
                }
                "compaction.summary_delta" => notices.push(e["payload"]["delta"].clone()),
                "message.delta" if e["itemId"] == "acp:delegation:m" => {
                    notices.push(e["payload"]["delta"].clone())
                }
                "message.delta" => deltas.push_str(e["payload"]["delta"].as_str().unwrap()),
                "reasoning.delta" => summary.push_str(e["payload"]["delta"].as_str().unwrap()),
                "turn.completed" => break e["payload"]["turn"].clone(),
                "item.started" | "item.completed" => {
                    let item = &e["payload"]["item"];
                    if item["type"] == "compaction" {
                        notices.push(e["type"].clone());
                    }
                    if matches!(item["type"].as_str(), Some("tool" | "file_change")) {
                        assert_eq!(e["itemId"], item["id"]);
                        assert_eq!(e["turnId"], running["id"]);
                        if item["id"] == "acp:tool:cmd" {
                            if e["type"] == "item.started" {
                                assert!(output.is_null());
                                output = item["liveOutputId"].clone();
                                assert!(output.is_string());
                                if mode == "resume-first" {
                                    // Agent 等待放行，读取若排在回合锁后面就会超时。
                                    let mut read = start(root, 4, "temporary");
                                    read["method"] = json!("command-output.read");
                                    read["params"] =
                                        json!({"taskId":"chat","outputId":output,"cursor":0});
                                    peer.send(read.clone()).await;
                                    assert_eq!(
                                        peer.read().await,
                                        json!({"id":4,"result":{"cursor":4,"text":"日志🌱","done":false}})
                                    );
                                    read["params"]["cursor"] = json!(4);
                                    peer.send(read).await;
                                    peer.send(json!({"cancelId":4})).await;
                                    assert_eq!(
                                        peer.read().await,
                                        json!({"id":4,"error":"ACP_HOST_REQUEST_FAILED"})
                                    );
                                    std::fs::remove_file(&pdf).unwrap();
                                    std::fs::remove_file(&png).unwrap();
                                    std::fs::write(agents.join("methods.continue"), "").unwrap();
                                }
                            } else {
                                assert_eq!(item["output"], "…");
                                assert_eq!(item["liveOutputId"], output);
                            }
                            continue;
                        }
                        tools.push(json!([e["type"], item["id"], item["status"], item["name"]]));
                    }
                }
                _ => panic!("{f}"),
            }
        };
        if mode == "resume-first" {
            // 等回合真正结束后才允许原连接发完成通知，验证不依赖活动回合。
            std::fs::write(agents.join("methods.complete"), "").unwrap();
            let event = loop {
                let frame = peer.read().await;
                if frame.get("catalogId").is_none() {
                    break frame;
                }
                peer.send(db.acp_response(frame).await).await;
            };
            url["externalStatus"] = json!("completed");
            assert_eq!(
                event["event"]["type"], "pending_request.resolved",
                "{event}"
            );
            assert_eq!(event["event"]["payload"]["request"], url);
            assert!(peer.foreground.iter().all(
                |frame| frame["projectId"] == "temporary" && frame["event"]["taskId"] == "chat"
            ));
            let states: Vec<_> = peer
                .foreground
                .iter()
                .map(|f| &f["event"]["payload"]["state"])
                .collect();
            assert_eq!(states[0]["foreground"], "running");
            assert!(
                states.iter().any(|s| s["foreground"] == "running"
                    && s["availableCommands"][0]["name"] == "review")
            );
            assert_eq!(states.last().unwrap()["foreground"], "idle");
            verify_background(&mut peer, &db, root, &agents, &completed).await;
        }
        assert_eq!(form_resolved, mode == "resume-first");
        assert_eq!(duplicate_rejected, mode == "resume-first");
        if mode == "resume-stall" {
            assert!(interrupted_at.unwrap().elapsed() >= Duration::from_secs(5));
        }
        assert_eq!(
            (settled, answered),
            if mode == "resume-prompt-error" {
                (false, false)
            } else {
                (true, true)
            }
        );
        assert_eq!(
            usage,
            [
                json!({"usage":{"usedTokens":12,"contextWindow":null},"outputTokens":0}),
                json!({"usage":{"usedTokens":20,"contextWindow":100}})
            ]
        );
        let check = json!({"text":"检查","status":"completed"});
        let build = json!({"text":"构建","status":"pending"});
        if mode != "resume-prompt-error" {
            assert_eq!(
                plans.pop(),
                Some(json!({"explanation":null,"steps":[{"text":"审批","status":"in_progress"}]}))
            );
        }
        assert_eq!(
            plans,
            [
                json!({"explanation":null,"steps":[{"text":"检查","status":"in_progress"}]}),
                json!({"explanation":"说明","steps":[]}),
                json!({"explanation":"说明","steps":[build]}),
                json!({"explanation":null,"steps":[check,build]}),
                json!({"explanation":null,"steps":[build]}),
                json!({"explanation":null,"steps":[]})
            ]
        );
        let unfinished = if expected == "interrupted" {
            "interrupted"
        } else {
            "failed"
        };
        assert_eq!(
            Value::Array(tools),
            json!([
                ["item.started", "acp:tool:edit", "running", "编辑"],
                ["item.started", "acp:tool:edit", "running", "编辑"],
                ["item.completed", "acp:tool:edit:files", "completed", null],
                ["item.completed", "acp:tool:edit", "completed", "编辑"],
                ["item.started", "acp:tool:read", "pending", "Tool"],
                ["item.completed", "acp:tool:read", unfinished, "Tool"]
            ])
        );
        assert_eq!(deltas, "你好🙂尾");
        let items = &completed["items"];
        if mode == "resume-first" {
            let saved: Value = serde_json::from_slice(&std::fs::read(&policy).unwrap()).unwrap();
            assert_eq!(saved["replayable"], false);
            for (n, kind, mime, bytes) in [
                (1, "image", "image/png", image.as_slice()),
                (3, "file", "application/pdf", b"%PDF-fixture".as_slice()),
            ] {
                let item = &items[0]["attachments"][n];
                assert_eq!(item["kind"], kind);
                assert_eq!(item["mediaType"], mime);
                let export = task_request(
                    &mut peer,
                    &db,
                    root,
                    "temporary",
                    "attachment.export",
                    json!({"taskId":"chat","attachmentId":item["id"]}),
                )
                .await;
                assert_eq!(
                    std::fs::read(export["result"]["path"].as_str().unwrap()).unwrap(),
                    bytes
                );
            }
            let directory = &items[0]["attachments"][2];
            assert_eq!(directory["kind"], "directory");
            assert_eq!(directory["mediaType"], "inode/directory");
            assert_eq!(directory["name"], "目录 #1");
            assert!(!items.to_string().contains(&folder));
            let denied = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "attachment.export",
                json!({"taskId":"chat","attachmentId":directory["id"]}),
            )
            .await;
            assert!(denied.get("error").is_some(), "{denied}");
            let file = &items[0]["attachments"][0];
            assert_eq!(file["name"], "资料.txt");
            assert_eq!(file["size"], "附件原文🌱".len());
            assert_eq!(running["items"][0], items[0]);
            let export = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "attachment.export",
                json!({"taskId":"chat","attachmentId":file["id"]}),
            )
            .await;
            assert_eq!(
                std::fs::read_to_string(export["result"]["path"].as_str().unwrap()).unwrap(),
                "附件原文🌱"
            );
        }
        if mode == "resume-first" {
            assert_eq!(
                json!(notices),
                json!([
                    "task.notice",
                    "item.started",
                    "片段",
                    "旧消息",
                    "item.completed"
                ])
            );
            check_children(items, "cancelled");
            assert_eq!(child_deltas, "子回复嵌套回复");
            assert_eq!(child_requests.len(), 4);
            assert!(child_requests.contains(&(json!("mcp_elicitation"), json!("expired"))));
            assert!(child_requests.contains(&(json!("tool_approval"), json!("resolved"))));
            assert_eq!(items[8]["summary"], "完整摘要");
            assert_eq!(items[9]["text"], "进度\n已同步");
        }
        assert_eq!(items[2]["text"], "你好");
        assert_eq!(items[3]["input"], json!({"path":"a.txt"}));
        assert_eq!(items[4]["changes"][0]["path"], "a.txt");
        assert_eq!(items[5]["text"], "🙂尾");
        assert_eq!(items[6]["name"], "Tool");
        assert!(output.is_string());
        assert!(items[7].get("liveOutputId").is_none());
        let read =
            |task: &str, cursor: u64| json!({"taskId":task,"outputId":output,"cursor":cursor});
        for (task, cursor, want) in [
            ("chat", 4, json!({"cursor":7,"text":"第二段","done":true})),
            ("other", 0, Value::Null),
            ("chat", 8, Value::Null),
        ] {
            let result = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "command-output.read",
                read(task, cursor),
            )
            .await;
            assert_eq!(result.get("result"), Some(&want), "{result}");
        }
        let log = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "attachment.export",
            json!({"taskId":"chat","attachmentId":items[7]["outputAttachments"][0]["id"]}),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(log["result"]["path"].as_str().unwrap()).unwrap(),
            "日志🌱第二段"
        );
        let file = &items[3]["outputAttachments"][0];
        assert_eq!(file["size"], 18000);
        let export = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "attachment.export",
            json!({"taskId":"chat","attachmentId":file["id"]}),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(export["result"]["path"].as_str().unwrap()).unwrap(),
            "长".repeat(6000)
        );
        assert_eq!(summary, "摘要");
        assert_eq!(completed["id"], running["id"]);
        assert_eq!(completed["status"], expected);
        if mode == "resume-prompt-error" {
            assert_eq!(
                completed["error"],
                "stream disconnected before completion: error sending request"
            );
        } else {
            assert!(completed["error"].is_null());
        }
        assert_eq!(items[6]["status"], unfinished);
        assert_eq!(
            db.call("task.read", json!({"id":"chat"})).await.unwrap()["status"],
            "idle"
        );
        let page = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.read",
            json!({"taskId":"chat","localOnly":true}),
        )
        .await;
        assert!(page["result"]["acpSession"].is_null());
        assert!(page["result"]["contextUsage"].is_null());
        let mut turns = page["result"]["turns"].as_array().unwrap().iter().rev();
        if mode == "resume-first" {
            let segment = turns.next().unwrap();
            assert_eq!(segment["acpBackground"], true);
            assert_eq!(segment["status"], "completed");
            assert!(segment["completedAt"].is_string());
            assert_eq!(segment["items"][0]["state"], "idle");
            assert_eq!(segment["items"][1]["output"], "完成");
            assert_eq!(segment["items"][2]["text"], "后台回复");
        }
        assert_eq!(turns.next(), Some(&completed));
    }
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/prompt")
            .count(),
        4
    );
    peer.finish(true).await;
}

async fn wait_for_cache_release(peer: &mut Peer, db: &LocalCatalog, seconds: u64) {
    loop {
        let frame = peer.read_with_timeout(seconds).await;
        let release = frame["operation"] == "acp.storage.release"
            && frame["payload"]["key"]
                .as_str()
                .is_some_and(|s| s.starts_with("history-cache:"));
        let reply = db.acp_response(frame).await;
        if release {
            assert_eq!(reply["result"], true);
        }
        peer.send(reply).await;
        if release {
            break;
        }
    }
}

async fn verify_background(
    peer: &mut Peer,
    db: &LocalCatalog,
    root: &Path,
    agents: &Path,
    parent: &Value,
) {
    std::fs::write(agents.join("methods.background"), "").unwrap();
    let mut id = Value::Null;
    let mut delta = String::new();
    let mut busy = false;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            if !busy && frame["operation"] == "acp.storage.read" && !delta.is_empty() {
                busy = true;
                peer.send(json!({"catalogId":frame["catalogId"],"result":{"owner":"other","pid":std::process::id()}})).await;
            } else {
                peer.send(db.acp_response(frame).await).await;
            }
            continue;
        }
        if frame["id"] == 31 {
            assert_eq!(frame["result"]["status"], "resolved");
            continue;
        }
        let e = &frame["event"];
        assert_eq!(e["taskId"], "chat", "{frame}");
        if id.is_null() {
            assert_eq!(e["type"], "acp.background.updated");
            assert!(e["payload"]["completedAt"].is_null());
            id = e["turnId"].clone();
            assert_ne!(id, parent["id"]);
            continue;
        }
        assert_eq!(e["turnId"], id);
        match e["type"].as_str().unwrap() {
            "pending_request.created" => {
                let q = &e["payload"]["request"];
                assert_eq!(q["itemId"], "acp:child:%E5%AD%90%3A1:acp:tool:late");
                // 最后一个窗口退订时仍有子任务等待审批，不能提前断开连接。
                let released = task_request(
                    peer,
                    db,
                    root,
                    "temporary",
                    "task.release",
                    json!({"taskId":"chat","leaseId":"another-view"}),
                )
                .await;
                assert_eq!(released.get("result"), Some(&Value::Null));
                let busy = task_request(
                    peer,
                    db,
                    root,
                    "temporary",
                    "session.unsubscribe",
                    json!({"taskId":"chat"}),
                )
                .await;
                assert_eq!(busy["result"]["status"], "busy");
                // 父任务目录已经空闲，独立宿主仍须保护等待审批的子会话。
                let pending =
                    task_request(peer, db, root, "temporary", "host.pending", json!({})).await;
                assert_eq!(pending["result"], true);
                let page = task_request(
                    peer,
                    db,
                    root,
                    "temporary",
                    "task.read",
                    json!({"taskId":"chat","localOnly":true}),
                )
                .await;
                let snapshot = &page["result"];
                assert_eq!(snapshot["acpSession"]["foreground"], "idle");
                assert_eq!(
                    snapshot["acpSession"]["availableCommands"][0]["name"],
                    "review"
                );
                assert_eq!(
                    snapshot["contextUsage"],
                    json!({"usedTokens":20,"contextWindow":100})
                );
                assert_eq!(snapshot["status"], "idle");
                assert_eq!(snapshot["pendingRequests"], json!([q]));
                let last = snapshot["turns"].as_array().unwrap().last().unwrap();
                assert_eq!(last["id"], id);
                assert_eq!(last["acpBackground"], true);
                // 后台段没有可中断的父 prompt，不能发送 session/cancel 或消费审批。
                let rejected = task_request(
                    peer,
                    db,
                    root,
                    "temporary",
                    "turn.interrupt",
                    json!({"taskId":"chat","turnId":id}),
                )
                .await;
                assert_eq!(rejected["error"], "ACP_HOST_REQUEST_FAILED");
                let mut answer = start(root, 31, "temporary");
                answer["method"] = json!("request.resolve");
                answer["params"] = json!({"projectId":"temporary","taskId":"chat","turnId":id,"itemId":q["itemId"],"type":q["type"],"requestId":q["requestId"],"resolution":{"decision":"allow"}});
                peer.send(answer).await;
            }
            "message.delta" => delta.push_str(e["payload"]["delta"].as_str().unwrap()),
            "provider.error" => {
                assert!(busy);
                assert_eq!(e["payload"]["willRetry"], true);
                let page = task_request(
                    peer,
                    db,
                    root,
                    "temporary",
                    "task.read",
                    json!({"taskId":"chat","localOnly":true}),
                )
                .await;
                let last = page["result"]["turns"].as_array().unwrap().last().unwrap();
                assert_eq!(last["id"], id);
                assert_eq!(last["items"][2]["text"], "后台回复");
                std::fs::write(agents.join("methods.retry-background"), "").unwrap();
            }
            "acp.background.updated" => {
                assert!(e["payload"]["completedAt"].is_string());
                break;
            }
            "pending_request.resolved" | "item.started" | "item.completed" => (),
            _ => panic!("{frame}"),
        }
    }
    assert!(busy);
    assert_eq!(delta, "后台回复");
    wait_for_cache_release(peer, db, 5).await;
    let pending = task_request(peer, db, root, "temporary", "host.pending", json!({})).await;
    assert_eq!(pending["result"], false);
    assert!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .ends_with("session/close\n")
    );
}

#[tokio::test]
async fn external_directories_follow_capabilities_and_resume_the_same_session() {
    use sha2::{Digest, Sha256};
    for supported in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        register_peer(
            &agents,
            "acp-custom",
            if supported {
                "resume-roots"
            } else {
                "resume-links"
            },
            true,
        );
        let extra = tempfile::tempdir().unwrap();
        let make = |path: std::path::PathBuf| {
            std::fs::create_dir(&path).unwrap();
            codexly_service::local_catalog::project_path(&path.canonicalize().unwrap())
        };
        let first = make(extra.path().join("一"));
        let second = make(extra.path().join("二"));
        let inside = make(root.join("内部"));
        db.call("task.put",json!({"id":"roots","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"测试","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        let lease = json!({"taskId":"roots","leaseId":"test"});
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            lease.clone(),
        )
        .await;
        for path in [&first, &second, &second] {
            let mut request = start(root, 1, "temporary");
            request["method"] = json!("prompt.start");
            request["params"] = json!({"taskId":"roots","input":{"text":"","images":[],"files":[],"skills":[],"textAttachments":[],"directories":[{"name":"工作区","path":inside},{"name":"其他","path":path},{"name":"重复","path":path}]}});
            peer.send(request).await;
            loop {
                let frame = peer.read().await;
                if frame.get("catalogId").is_some() {
                    peer.send(db.acp_response(frame).await).await;
                    continue;
                }
                assert!(frame.get("error").is_none(), "{frame}");
                if frame["event"]["type"] == "turn.completed" {
                    assert_eq!(frame["event"]["payload"]["turn"]["status"], "completed");
                    break;
                }
            }
        }
        task_request(&mut peer, &db, root, "temporary", "task.release", lease).await;
        let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"roots"));
        let record: Value = serde_json::from_slice(
            &std::fs::read(
                base.join("session-initialization")
                    .join(format!("{key}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(record["sessionId"], "hidden-session");
        let read = json!({"taskId":"roots"});
        let config = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            read.clone(),
        )
        .await;
        assert!(config["result"].is_array(), "{config}");
        let calls = || std::fs::read_to_string(agents.join("methods.roots")).unwrap();
        let history: Vec<Value> = calls()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        if supported {
            assert_eq!(record["additionalDirectories"], json!([first, second]));
            assert_eq!(
                Value::Array(history.clone()),
                json!([
                    ["session/new", [first]],
                    ["session/resume", [first, second]],
                    ["session/resume", [first, second]]
                ])
            );
            // 旧目录被替换后禁止在恢复时沿用原有权限，不能静默重建会话。
            std::fs::remove_dir(&first).unwrap();
            std::fs::write(&first, "replaced").unwrap();
            let failed = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.config.read",
                read,
            )
            .await;
            assert!(failed.get("error").is_some());
            assert_eq!(calls().lines().count(), history.len());
        } else {
            assert!(record.get("additionalDirectories").is_none());
            assert_eq!(
                history,
                [
                    json!(["session/new", null]),
                    json!(["session/resume", null])
                ]
            );
        }
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn continuation_uses_committed_source_only_and_keeps_an_independent_target_copy() {
    use sha2::{Digest, Sha256};
    for long in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        register_peer(&agents, "acp-custom", "resume-context", true);
        let mut peer = Peer::new(root);
        for (id, provider, status) in [
            ("target", "acp-custom", "idle"),
            ("source", "codex", "idle"),
            ("same", "acp-custom", "idle"),
            ("busy", "codex", "active"),
        ] {
            db.call("task.put",json!({"id":id,"provider":provider,"projectId":null,"cwd":root,"sessionId":null,"title":"来源","pinned":false,"archived":false,"updatedAt":1,"status":status})).await.unwrap();
        }
        let path = base
            .join("history")
            .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
                b"source",
            )));
        std::fs::create_dir_all(&path).unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        let mut data = String::new();
        let count = if long { 22 } else { 1 };
        for i in 0..count {
            let line = json!({"id":i.to_string(),"items":[{"type":"message","role":"user","text":if i==0{"实现导出"}else{"跟进"}},{"type":"tool","name":"terminal","output":"内部输出"},{"type":"message","role":"assistant","text":if i==count-1{"最近回复"}else{"早期正文"}}]});
            data += &format!("{line}\n");
        }
        std::fs::write(
            path.join("current"),
            json!({"generation":generation,"end":data.len()}).to_string(),
        )
        .unwrap();
        data += "{\"id\":\"未提交\",\"items\":[]}\n";
        std::fs::write(path.join(format!("{generation}.jsonl")), &data).unwrap();
        let mut params = json!({"taskId":"target","input":{"text":"继续","skills":[],"files":[],"images":[],"textAttachments":[]},"initialConfig":{"pick":"b","effort":"high"},"configOverrides":{"flag":true},"continuationSourceTaskId":"source"});
        for invalid in ["target", "same", "busy", "missing"] {
            let mut bad = params.clone();
            bad["continuationSourceTaskId"] = json!(invalid);
            let result = task_request(&mut peer, &db, root, "temporary", "prompt.start", bad).await;
            assert!(result.get("error").is_some(), "{result}");
        }
        assert!(!agents.join("methods").exists());
        if !long {
            params["configOverrides"] = json!({"unknown":"invalid"});
            let result = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "prompt.start",
                params.clone(),
            )
            .await;
            assert!(result.get("error").is_some(), "{result}");
            params["configOverrides"] = json!({"flag":true});
        }
        let mut request = start(root, 1, "temporary");
        request["method"] = json!("prompt.start");
        request["params"] = params.clone();
        peer.send(request).await;
        let completed = loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_some() {
                peer.send(db.acp_response(frame).await).await;
                continue;
            }
            assert!(frame.get("error").is_none(), "{frame}");
            assert!(!frame.to_string().contains("实现导出"));
            if frame["event"]["type"] == "turn.completed" {
                break frame["event"]["payload"]["turn"].clone();
            }
        };
        assert_eq!(completed["status"], "completed", "{completed}");
        let user = &completed["items"][0];
        assert_eq!(user["text"], "继续");
        let attachments = user["attachments"].as_array().unwrap();
        assert_eq!(attachments.len(), if long { 2 } else { 1 });
        let file = attachments.last().unwrap();
        assert_eq!(file["name"], "接续记录.md");
        assert_eq!(file["continuationSourceTaskId"], "source");
        assert_eq!(
            std::fs::read_to_string(path.join(format!("{generation}.jsonl"))).unwrap(),
            data
        );
        let repeated =
            task_request(&mut peer, &db, root, "temporary", "prompt.start", params).await;
        assert!(repeated.get("error").is_some());
        std::fs::remove_dir_all(path).unwrap();
        let exported = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "attachment.export",
            json!({"taskId":"target","attachmentId":file["id"]}),
        )
        .await;
        let saved = std::fs::read_to_string(exported["result"]["path"].as_str().unwrap()).unwrap();
        assert!(saved.contains("实现导出") && saved.contains("最近回复"));
        let log = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert_eq!(log.matches("session/prompt").count(), 1);
        assert_eq!(log.matches("session/new").count(), 1);
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn task_fork_is_idempotent_and_only_uses_native_latest_for_whole_history() {
    #[cfg(unix)]
    check_native_latest_fork("acp-antigravity-acp").await;
    check_native_latest_fork("acp-codefree-o").await;
}

async fn check_native_latest_fork(engine: &str) {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    match engine {
        #[cfg(unix)]
        "acp-antigravity-acp" => register_agy_peer(&agents, "resume-fork"),
        _ => {
            register_peer(&agents, engine, "resume-fork", true);
        }
    }
    if engine == "acp-codefree-o" {
        let home = root.join(".codefree-o/.local/share");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("codefree.json"), "{}").unwrap();
    }
    let mut peer = Peer::new(root);
    db.call("task.put",json!({"id":"src","provider":engine,"projectId":null,"cwd":root,"sessionId":"hidden-session","title":"来源","pinned":true,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let hash = |bytes: &[u8]| codexly_service::encoding::encode_lower_hex(Sha256::digest(bytes));
    let key = hash(b"src");
    let dir = base.join("history").join(&key);
    let storage = dir.join("content-attachments");
    let blobs = storage.join("blobs").join(&key);
    let refs = storage.join("references").join(&key);
    std::fs::create_dir_all(&blobs).unwrap();
    std::fs::create_dir_all(&refs).unwrap();
    let blob = hash(b"text");
    let attachment =
        json!({"id":"history-file","name":"a.txt","size":4,"kind":"text","mediaType":"text/plain"});
    std::fs::write(
        refs.join(hash(b"history-file")),
        json!({"schemaVersion":1,"blobKey":blob,"attachment":attachment}).to_string(),
    )
    .unwrap();
    let generation = uuid::Uuid::new_v4().to_string();
    let body = json!({"id":"a","status":"completed","items":[
        {"id":"u","role":"user","type":"message","attachments":[attachment]},
        {"id":"reply","role":"assistant","type":"message","text":"第一段"},
        {"id":"acp:child:1","role":"assistant","type":"message","text":"子任务"},
        {"id":"tail","role":"assistant","type":"message","text":"最后一段"}],
        "stopReason":"end_turn","itemTimings":{"reply":1,"tail":2}});
    let line = format!("{body}\n");
    std::fs::write(
        dir.join("current"),
        json!({"generation":generation,"end":line.len()}).to_string(),
    )
    .unwrap();
    let path = dir.join(format!("{generation}.jsonl"));
    let data = format!("{line}未提交");
    std::fs::write(&path, &data).unwrap();
    let params =
        json!({"taskId":"src","idempotencyKey":"cut","lastTurnId":"a","lastItemId":"reply"});
    for item in ["reply", "u", "acp:child:1", "missing"] {
        let mut invalid = params.clone();
        invalid["lastItemId"] = json!(item);
        let failed = task_request(&mut peer, &db, root, "temporary", "task.fork", invalid).await;
        assert!(failed.get("error").is_some(), "{failed}");
        std::fs::write(blobs.join(&blob), b"text").unwrap();
    }
    // 无精确原生锚点时拒绝创建，禁止把截断历史变成接续前缀。
    let cut = task_request(&mut peer, &db, root, "temporary", "task.fork", params).await;
    assert!(cut.get("error").is_some(), "{cut}");
    // 在活动来源上分支，整个过程只应存在一次握手和一次来源恢复。
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.retain",
        json!({"taskId":"src","leaseId":"v"}),
    )
    .await;
    let state = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.state.read",
        json!({"taskId":"src"}),
    )
    .await;
    assert!(state.get("result").is_some(), "{state}");
    // 同一进程累计登记 64 个根会话后，分支必须在创建之前选用新连接。
    let rotate = engine == "acp-codefree-o";
    if rotate {
        for i in 1..64 {
            let id = format!("extra-{i}");
            db.call("task.put",json!({"id":id,"provider":engine,"projectId":null,"cwd":root,"sessionId":id,"title":"复用","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
            let lease = json!({"taskId":id,"leaseId":"v"});
            task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "task.retain",
                lease.clone(),
            )
            .await;
            let read = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.config.read",
                json!({"taskId":id}),
            )
            .await;
            assert!(read["result"].is_array(), "{i} {read}");
            task_request(&mut peer, &db, root, "temporary", "task.release", lease).await;
        }
    }
    let latest = json!({"taskId":"src","idempotencyKey":"latest"});
    let fork = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.fork",
        latest.clone(),
    )
    .await;
    assert!(fork["result"]["task"]["id"].is_string(), "{fork}");
    assert!(!fork.to_string().contains("forked"));
    assert_eq!(
        fork,
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.fork",
            latest.clone()
        )
        .await
    );
    let child = fork["result"]["task"]["id"].as_str().unwrap();
    assert_eq!(
        std::fs::read(
            base.join("history")
                .join(hash(child.as_bytes()))
                .join("content-attachments/blobs")
                .join(hash(child.as_bytes()))
                .join(&blob)
        )
        .unwrap(),
        b"text"
    );
    let state = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.state.read",
        json!({"taskId":child}),
    )
    .await;
    assert!(
        state["result"]["configOptions"]
            .as_array()
            .is_some_and(|values| !values.is_empty()),
        "{state}"
    );
    // 首发直接使用 fork 返回的活动会话，不再关闭、回放和恢复。

    let mut request = start(root, 1, "temporary");
    request["method"] = json!("prompt.start");
    request["params"] = json!({"taskId":fork["result"]["task"]["id"],"input":{"text":"继续","skills":[],"files":[],"images":[],"textAttachments":[]}});
    peer.send(request).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
            continue;
        }
        assert!(frame.get("error").is_none(), "{frame}");
        if frame["event"]["type"] == "turn.completed" {
            assert_eq!(
                frame["event"]["payload"]["turn"]["status"], "completed",
                "{frame}"
            );
            break;
        }
    }
    let replay = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":fork["result"]["task"]["id"]}),
    )
    .await;
    assert!(replay.to_string().contains("分支新回复"), "{replay}");
    assert!(replay.to_string().contains("最后一段"), "{replay}");
    let methods = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert!(
        !methods.contains("session/load")
            && methods.matches("session/resume").count() == if rotate { 64 } else { 1 }
            && methods.matches("initialize").count() == if rotate { 2 } else { 1 },
        "{methods}"
    );
    assert_eq!(std::fs::read_to_string(path).unwrap(), data);
    let deleted = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.delete",
        json!({"taskId":child}),
    )
    .await;
    assert_eq!(deleted["event"]["type"], "task.removed");
    assert_eq!(peer.task_reply(&db).await, json!({"id":1,"result":null}));
    let retry = task_request(&mut peer, &db, root, "temporary", "task.fork", latest).await;
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/fork")
            .count(),
        1
    );
    assert_eq!(retry["error"], "IDEMPOTENCY_CONFLICT", "{retry}");
    peer.finish(true).await;
}

#[tokio::test]
async fn codex_task_fork_checks_child_ownership_without_blocking_source() {
    check_codex_fork(None).await;
}

#[tokio::test]
async fn codex_fork_keeps_child_when_its_configuration_cannot_be_adopted() {
    check_codex_fork(Some("config")).await;
}

#[tokio::test]
async fn codex_fork_cancels_read_only_lookup_without_closing_source() {
    check_codex_fork(Some("cancel")).await;
}

async fn check_codex_fork(failure: Option<&str>) {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    let mut record = register_peer(&agents, "codex", "resume-branch", true);
    if let Some(failure) = failure {
        record["env"]["TEST_SOURCE_FAILURE"] = json!(failure);
        std::fs::write(agents.join("codex.json"), record.to_string()).unwrap();
    }
    let mut peer = Peer::new(root);
    db.call("task.put",json!({"id":"src","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"来源","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let dir = base
        .join("history")
        .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            b"src",
        )));
    std::fs::create_dir_all(&dir).unwrap();
    let generation = uuid::Uuid::new_v4().to_string();
    let reply = "acp:message:assistant:first";
    let body = json!({"id":"a","status":"completed","items":[{"id":reply,"role":"assistant","type":"message","text":"首条"}]});
    let data = format!("{body}\n{}\n", json!({"id":"b","items":[]}));
    std::fs::write(
        dir.join("current"),
        json!({"generation":generation,"end":data.len()}).to_string(),
    )
    .unwrap();
    std::fs::write(dir.join(format!("{generation}.jsonl")), data).unwrap();
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.retain",
        json!({"taskId":"src","leaseId":"v"}),
    )
    .await;
    let state = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.state.read",
        json!({"taskId":"src"}),
    )
    .await;
    assert!(state.get("result").is_some(), "{state}");
    let params =
        json!({"taskId":"src","lastTurnId":"a","lastItemId":reply,"idempotencyKey":"live"});
    if failure == Some("cancel") {
        let mut request = start(root, 1, "temporary");
        request["method"] = json!("task.fork");
        request["params"] = params;
        peer.send(request).await;
        cancel_after_marker(&mut peer, &db, &agents, "loading source").await;
        loop {
            let frame = peer.read().await;
            if frame["catalogId"].is_number() {
                peer.send(db.acp_response(frame).await).await;
            } else if frame["id"] == 1 {
                assert!(frame["error"].is_string(), "{frame}");
                break;
            }
        }
        let state = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.state.read",
            json!({"taskId":"src"}),
        )
        .await;
        assert!(state["result"]["configOptions"].is_array(), "{state}");
        let log = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert!(!log.contains("thread/fork"), "{log}");
        assert!(!log.contains("thread/unsubscribe"), "{log}");
        assert_eq!(log.matches("thread/resume").count(), 1, "{log}");
        peer.finish(true).await;
        return;
    }
    let fork = task_request(&mut peer, &db, root, "temporary", "task.fork", params).await;
    assert!(fork["result"]["task"]["id"].is_string(), "{fork}");
    let child = &fork["result"]["task"]["id"];
    if failure == Some("config") {
        assert_eq!(
            db.call("task.read", json!({"id":child})).await.unwrap()["sessionId"],
            "forked"
        );
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            json!({"taskId":child,"leaseId":"child"}),
        )
        .await;
        for task in ["src", child.as_str().unwrap()] {
            let state = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.state.read",
                json!({"taskId":task}),
            )
            .await;
            assert!(
                state["result"]["configOptions"].is_array(),
                "{task} {state}"
            );
        }
        let log = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert_eq!(log.matches("thread/fork").count(), 1, "{log}");
        assert_eq!(log.matches("thread/resume").count(), 2, "{log}");
        peer.finish(true).await;
        return;
    }
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":child,"summary":true,"localOnly":false}),
    )
    .await;
    assert_eq!(page["result"]["writeAccess"], "writable", "{page}");
    assert!(page.to_string().contains("首条"));
    let methods = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(methods.matches("thread/resume").count(), 1, "{methods}");
    assert_eq!(methods.matches("initialize").count(), 1, "{methods}");
    peer.finish(true).await;
    let methods = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(methods.matches("thread/fork").count(), 1, "{methods}");
}

#[tokio::test]
async fn task_fork_rechecks_cursor_and_retries_only_catalog_publication() {
    use sha2::{Digest, Sha256};
    for mode in [
        "resume-cursor-after",
        "resume-cursor-before",
        "resume-cursor-gap",
        "resume-cursor-partial",
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        let engine = "acp-custom";
        register_peer(&agents, engine, mode, true);
        let mut peer = Peer::new(root);
        db.call("task.put",json!({"id":"src","provider":engine,"projectId":null,"cwd":root,"sessionId":"hidden-session","title":"来源","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let dir = base
            .join("history")
            .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
                b"src",
            )));
        std::fs::create_dir_all(&dir).unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        let mut body = json!({"id":"a","status":"completed","items":[{"id":"acp:message:assistant:first","role":"assistant","type":"message","text":"首条"}]});
        if matches!(mode, "resume-cursor-after" | "resume-cursor-partial") {
            body["items"]
                .as_array_mut()
                .unwrap()
                .push(json!({"id":"second","role":"assistant","type":"message","text":"尾部"}));
        }
        let data = format!("{body}\n{}\n", json!({"id":"b","items":[]}));
        std::fs::write(
            dir.join("current"),
            json!({"generation":generation,"end":data.len()}).to_string(),
        )
        .unwrap();
        std::fs::write(dir.join(format!("{generation}.jsonl")), data).unwrap();
        let params = json!({"taskId":"src","lastTurnId":"a","lastItemId":"acp:message:assistant:first","idempotencyKey":"retry"});
        let mut request = start(root, 1, "temporary");
        request["method"] = json!("task.fork");
        request["params"] = params.clone();
        peer.send(request).await;
        let mut attempted = None;
        loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_none() {
                assert!(frame["error"].is_string(), "{frame}");
                break;
            }
            if frame["operation"] == "task.put" {
                attempted = Some(frame["payload"].clone());
                peer.send(json!({"catalogId":frame["catalogId"],"error":"busy"}))
                    .await;
            } else {
                peer.send(db.acp_response(frame).await).await;
            }
        }
        let native = matches!(mode, "resume-cursor-after" | "resume-cursor-before");
        if !native {
            assert!(attempted.is_none(), "不能为失效游标创建接续任务");
            peer.finish(true).await;
            continue;
        }
        let attempted = attempted.expect("分支必须到达目录写入");
        assert_eq!(
            attempted["sessionId"],
            if native { json!("forked") } else { Value::Null }
        );
        peer.finish(true).await;
        let mut peer = Peer::new(root);
        let target = base
            .join("history")
            .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
                attempted["id"].as_str().unwrap().as_bytes(),
            )));
        if mode == "resume-cursor-after" {
            // 即使长度不变，正文被替换也不能把残留副本登记成可用分支。
            let head: Value =
                serde_json::from_slice(&std::fs::read(target.join("current")).unwrap()).unwrap();
            let path = target.join(format!("{}.jsonl", head["generation"].as_str().unwrap()));
            let original = std::fs::read_to_string(&path).unwrap();
            std::fs::write(&path, original.replace("首条", "改写")).unwrap();
            let rejected = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "task.fork",
                params.clone(),
            )
            .await;
            assert!(rejected.get("error").is_some(), "{rejected}");
            assert!(
                db.call("task.read", json!({"id":attempted["id"]}))
                    .await
                    .unwrap()
                    .is_null()
            );
            std::fs::write(&path, original).unwrap();
        }
        let retry = task_request(&mut peer, &db, root, "temporary", "task.fork", params).await;
        assert_eq!(retry["result"]["task"]["id"], attempted["id"], "{retry}");
        let saved = db
            .call("task.read", json!({"id":attempted["id"]}))
            .await
            .unwrap();
        assert_eq!(saved["sessionId"], attempted["sessionId"]);
        assert!(!target.join("fork-publication.json").exists());
        let methods = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert_eq!(methods.matches("session/load").count(), 1);
        assert_eq!(methods.matches("session/fork").count(), usize::from(native));
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn queue_import_order_and_events_survive_restart() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    db.call("task.put",json!({"id":"t","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"排队","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let hash = |s: &str| codexly_service::encoding::encode_lower_hex(Sha256::digest(s.as_bytes()));
    let dir = root.join("宿主 data/queues");
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join(hash("t"));
    let batch = "cb61f4fd-05f1-482b-8e92-18ca0785477d";
    let history = format!("history-{}", hash("item"));
    let attachment = format!("queue-{batch}-{history}");
    let refs = root
        .join("宿主 data/queue-attachments")
        .join(hash("t"))
        .join(batch)
        .join("references")
        .join(hash("t"));
    std::fs::create_dir_all(&refs).unwrap();
    std::fs::write(refs.join(hash(&history)),json!({"schemaVersion":1,"attachment":{"id":history,"name":"note","size":3,"kind":"text","mediaType":"text/plain"},"blobKey":hash("abc")}).to_string()).unwrap();
    let mut first = json!({"id":"a","projectId":"other","taskId":"t","clientUserMessageId":"m1","status":"editing","input":{"type":"prompt","text":"one","skills":[],"attachments":[{"id":attachment}]}});
    let second = json!({"id":"b","projectId":"temporary","taskId":"t","clientUserMessageId":"m2","status":"queued","input":{"type":"prompt","text":"two","skills":[],"attachments":[{"id":batch}]},"execution":{"state":"starting"}});
    let mut peer = Peer::new(root);
    let list = json!({"taskId":"t"});
    std::fs::write(&file, json!([first, second]).to_string()).unwrap();
    assert!(
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "queue.list",
            list.clone()
        )
        .await["error"]
            .is_string()
    );
    first["projectId"] = json!("temporary");
    let mut accepted = second.clone();
    accepted["execution"] = json!({"state":"started","turn":{"id":"turn","items":[],"startedAt":"bad","completedAt":null,"status":"running","error":null}});
    std::fs::write(&file, json!([first, accepted]).to_string()).unwrap();
    assert!(
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "queue.list",
            list.clone()
        )
        .await["error"]
            .is_string()
    );
    std::fs::write(&file, json!([first, second]).to_string()).unwrap();
    let page = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "queue.list",
        list.clone(),
    )
    .await;
    let data = &page["result"]["data"];
    assert_eq!(data[0]["attachments"][0]["id"], attachment, "{page}");
    assert_eq!(data[1]["attachments"][0]["size"], 0);
    assert!(data[1].get("execution").is_none());
    std::fs::write(&file, "[]").unwrap();
    let up = json!({"taskId":"t","queuedSubmissionId":"a","offset":-1});
    assert_eq!(
        task_request(&mut peer, &db, root, "temporary", "queue.move", up).await["result"]["moved"],
        false
    );
    assert!(
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "queue.reorder",
            json!({"taskId":"t","queuedSubmissionIds":["b","b"]})
        )
        .await["error"]
            .is_string()
    );
    for (method, params, head) in [
        (
            "queue.move",
            json!({"taskId":"t","queuedSubmissionId":"b","offset":-1}),
            "b",
        ),
        (
            "queue.reorder",
            json!({"taskId":"t","queuedSubmissionIds":["a","b"]}),
            "a",
        ),
        (
            "queue.move",
            json!({"taskId":"t","queuedSubmissionId":"a","offset":1}),
            "b",
        ),
    ] {
        let event = task_request(&mut peer, &db, root, "temporary", method, params).await;
        assert_eq!(
            event,
            json!({"projectId":"temporary","event":{"type":"queue.changed","provider":"codex","taskId":"t","payload":{}}})
        );
        loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_none() {
                assert_eq!(frame["result"]["queue"]["data"][0]["id"], head);
                break;
            }
            peer.send(db.acp_response(frame).await).await;
        }
    }
    peer.finish(true).await;
    let mut peer = Peer::new(root);
    assert_eq!(
        task_request(&mut peer, &db, root, "temporary", "queue.list", list).await["result"]["data"]
            [0],
        data[1]
    );
    assert_eq!(
        db.call(
            "acp.queue",
            json!({"action":"next","projectId":"temporary","taskId":"t"})
        )
        .await
        .unwrap(),
        second
    );
    peer.finish(true).await;
}

async fn queue_call(
    peer: &mut Peer,
    db: &LocalCatalog,
    root: &Path,
    method: &str,
    mut p: Value,
) -> Value {
    let mut m = start(root, 91, "temporary");
    m["method"] = json!(method);
    p["taskId"] = json!("q");
    m["params"] = p;
    peer.send(m).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["id"] == 91 {
            return frame;
        } else {
            assert!(frame["event"]["type"].is_string(), "{frame}");
        }
    }
}

#[tokio::test]
async fn queue_text_delivery_preserves_barriers_and_drains_after_completion() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume-rewind-ok", true);
    db.call("task.put",json!({"id":"q","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"队列","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let first = json!({"id":"first","taskId":"q","projectId":"temporary","status":"editing","clientUserMessageId":"m1","input":{"type":"prompt","text":"草稿","attachments":[],"skills":[]}});
    db.call(
        "acp.queue",
        json!({"action":"import","projectId":"temporary","taskId":"q","web":[],"desktop":[first]}),
    )
    .await
    .unwrap();
    let input = json!({"text":"排队","skills":[],"images":[],"files":[],"textAttachments":[]});
    let add = json!({"clientUserMessageId":"m2","input":input});
    let reply = queue_call(&mut peer, &db, root, "queue.add", add.clone()).await;
    let id = &reply["result"]["queuedSubmission"]["id"];
    assert!(id.is_string(), "{reply}");
    let duplicate = queue_call(&mut peer, &db, root, "queue.add", add.clone()).await;
    assert_eq!(
        duplicate["result"]["queue"]["data"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let target = json!({"queuedSubmissionId":id});
    assert_eq!(
        queue_call(&mut peer, &db, root, "queue.start", target.clone()).await["error"],
        "TURN_NOT_RUNNING"
    );
    let mut update = json!({"queuedSubmissionId":id,"input":input,"status":"editing"});
    update["input"]["text"] = json!("已编辑");
    assert_eq!(
        queue_call(&mut peer, &db, root, "queue.update", update.clone()).await["result"]["queuedSubmission"]
            ["text"],
        "已编辑"
    );
    assert_eq!(
        queue_call(
            &mut peer,
            &db,
            root,
            "queue.delete",
            json!({"queuedSubmissionId":"first"})
        )
        .await["result"]["deleted"],
        true
    );
    assert!(!agents.join("methods").exists());
    queue_call(
        &mut peer,
        &db,
        root,
        "queue.add",
        json!({"clientUserMessageId":"m3","input":input}),
    )
    .await;
    update["status"] = json!("queued");
    let saved = queue_call(&mut peer, &db, root, "queue.update", update).await;
    assert_eq!(
        saved["result"]["queue"]["data"].as_array().unwrap().len(),
        1,
        "{saved}"
    );
    let mut delivered = Vec::new();
    while delivered.len() < 2 {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
        } else if f["event"]["type"] == "turn.completed" {
            let t = &f["event"]["payload"]["turn"];
            assert_eq!(t["status"], "completed", "{t}");
            delivered.push(t["items"][0]["text"].clone());
        }
    }
    assert_eq!(delivered, vec![json!("已编辑"), json!("排队")]);
    peer.finish(true).await;
    drop(db);
    // 两次投递已结束且队列为空。目录与宿主都重启后，重试首个入队请求只能拿到原回执。
    let db = LocalCatalog::at(root).unwrap();
    let mut peer = Peer::new(root);
    let replay = queue_call(&mut peer, &db, root, "queue.add", add).await;
    assert_eq!(
        replay["result"]["queuedSubmission"],
        reply["result"]["queuedSubmission"]
    );
    assert_eq!(replay["result"]["queue"]["data"], json!([]));
    let conflict=queue_call(&mut peer,&db,root,"queue.add",json!({"clientUserMessageId":"m2","input":{"text":"不同正文","skills":[],"images":[],"files":[],"textAttachments":[]}})).await;
    assert_eq!(conflict["error"], "IDEMPOTENCY_CONFLICT");
    assert_eq!(
        queue_call(&mut peer, &db, root, "queue.list", json!({})).await["result"]["data"],
        json!([])
    );
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/prompt")
            .count(),
        2
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn queue_start_releases_only_unsent_and_recovers_lost_receipt() {
    for fault in ["claim", "unsent", "starting", "started", "none"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        register_peer(&agents, "acp-custom", "resume-rewind-ok", true);
        db.call("task.put",json!({"id":"q","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"队列","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let row = json!({"id":"a","taskId":"q","projectId":"temporary","status":"queued","clientUserMessageId":"m","input":{"type":"prompt","text":"消息","attachments":[],"skills":[]}});
        db.call("acp.queue",json!({"action":"import","projectId":"temporary","taskId":"q","web":[],"desktop":[row]})).await.unwrap();
        let mut peer = Peer::new(root);
        assert_eq!(
            queue_call(
                &mut peer,
                &db,
                root,
                "queue.start",
                json!({"expectedTurnId":"stale"})
            )
            .await["error"],
            "TURN_NOT_RUNNING"
        );
        let mut m = start(root, 91, "temporary");
        m["method"] = json!("queue.start");
        m["params"] = json!({"taskId":"q","queuedSubmissionId":"a"});
        peer.send(m).await;
        let mut receipt = Value::Null;
        let mut accepted = Value::Null;
        let mut injected = false;
        loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_some() {
                let p = &frame["payload"];
                if fault == "unsent"
                    && frame["operation"] == "task.patch"
                    && p["status"] == "active"
                {
                    injected = true;
                    peer.send(json!({"catalogId":frame["catalogId"],"error":"busy"}))
                        .await;
                } else if fault == "claim" && p["execution"]["state"] == "starting" {
                    assert_eq!(db.acp_response(frame.clone()).await["result"], true);
                    injected = true;
                    peer.send(json!({"catalogId":frame["catalogId"],"error":"lost"}))
                        .await;
                } else if matches!(fault, "starting" | "started")
                    && p["execution"]["state"] == "started"
                    && !injected
                {
                    // 模拟两种断线边界。目录可能还没提交，也可能已经写入但回执丢失。
                    if fault == "started" {
                        assert_eq!(db.acp_response(frame.clone()).await["result"], true);
                    }
                    injected = true;
                    peer.send(json!({"catalogId":frame["catalogId"],"error":"lost"}))
                        .await;
                } else {
                    peer.send(db.acp_response(frame).await).await;
                }
            } else if frame["id"] == 91 {
                receipt = frame;
                if matches!(fault, "claim" | "unsent") {
                    break;
                }
            } else if frame["event"]["type"] == "turn.started" {
                accepted = frame["event"]["payload"]["turn"].clone();
            } else if frame["event"]["type"] == "turn.completed" {
                break;
            }
        }
        assert_eq!(injected, fault != "none");
        peer.finish(true).await;
        let next = db
            .call(
                "acp.queue",
                json!({"projectId":"temporary","taskId":"q","action":"next"}),
            )
            .await
            .unwrap();
        let mut peer = Peer::new(root);
        match fault {
            "unsent" => {
                assert!(receipt["error"].is_string());
                assert_eq!(next, row);
            }
            "claim" | "starting" => {
                assert_eq!(receipt["error"], "SUBMISSION_OUTCOME_UNKNOWN");
                assert_eq!(next["execution"]["state"], "starting");
                assert_eq!(
                    queue_call(&mut peer, &db, root, "queue.start", json!({})).await["error"],
                    "SUBMISSION_OUTCOME_UNKNOWN"
                );
            }
            "started" => {
                assert_eq!(receipt["error"], "SUBMISSION_OUTCOME_UNKNOWN");
                assert!(next.is_null());
            }
            _ => {
                assert_eq!(
                    receipt["result"],
                    json!({"taskId":"q","turn":accepted,"queue":{"data":[]}})
                );
                assert!(next.is_null());
            }
        }
        assert_eq!(
            std::fs::read_to_string(agents.join("methods"))
                .unwrap_or_default()
                .matches("session/prompt")
                .count(),
            usize::from(!matches!(fault, "claim" | "unsent"))
        );
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn queue_attachments_survive_restart_and_transfer_to_history() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let data = root.join("engines/acp");
    register_peer(&data.join("agents"), "acp-custom", "resume-queue", true);
    db.call("task.put",json!({"id":"q","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"附件","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let first = json!({"id":"first","taskId":"q","projectId":"temporary","status":"editing","clientUserMessageId":"m1","input":{"type":"prompt","text":"草稿","attachments":[],"skills":[]}});
    db.call(
        "acp.queue",
        json!({"action":"import","projectId":"temporary","taskId":"q","web":[],"desktop":[first]}),
    )
    .await
    .unwrap();
    let mut peer = Peer::in_directory(root, "", &data);
    let png = root.join("a.png");
    let pdf = root.join("b.pdf");
    std::fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
    std::fs::write(&pdf, b"%PDF-test").unwrap();
    let path = codexly_service::local_catalog::project_path(&root.canonicalize().unwrap());
    let input = json!({"text":"","skills":[],"images":[{"path":png,"mediaType":"image/png","detail":"auto"}],"files":[{"path":pdf,"name":"b.pdf","mediaType":"application/pdf"}],"textAttachments":[{"name":"note.txt","text":"内容"}],"directories":[{"name":"工作区","path":path}]});
    let add = queue_call(
        &mut peer,
        &db,
        root,
        "queue.add",
        json!({"input":input,"clientUserMessageId":"m2"}),
    )
    .await;
    let stored = &add["result"]["queuedSubmission"];
    let items = &stored["attachments"];
    assert_eq!(items.as_array().map(Vec::len), Some(4), "{add}");
    let mut edit = json!({"queuedSubmissionId":stored["id"],"status":"queued","input":{"text":"","skills":[],"images":[],"files":[],"textAttachments":[]},"retainedAttachmentIds":[items[0]["id"],items[0]["id"]]});
    assert!(
        queue_call(&mut peer, &db, root, "queue.update", edit.clone()).await["error"].is_string()
    );
    edit["retainedAttachmentIds"] = Value::Array(
        items
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].clone())
            .collect(),
    );
    let kept = queue_call(&mut peer, &db, root, "queue.update", edit).await;
    assert_eq!(kept["result"]["queuedSubmission"]["attachments"], *items);
    let export = json!({"attachmentId":items[1]["id"]});
    let preview = queue_call(&mut peer, &db, root, "attachment.export", export.clone()).await;
    assert_eq!(
        std::fs::read_to_string(preview["result"]["path"].as_str().unwrap()).unwrap(),
        "内容"
    );
    assert_eq!(
        queue_call(
            &mut peer,
            &db,
            root,
            "attachment.export",
            json!({"attachmentId":items[1]["id"],"maxBytes":1})
        )
        .await["error"],
        "ATTACHMENT_NOT_FOUND"
    );
    peer.finish(true).await;
    std::fs::remove_file(png).unwrap();
    std::fs::remove_file(pdf).unwrap();
    let mut peer = Peer::in_directory(root, "", &data);
    // 相同长度的内容被替换也必须拒绝投递，不能只检查文件大小。
    use sha2::{Digest, Sha256};
    let hash = |s: &str| codexly_service::encoding::encode_lower_hex(Sha256::digest(s.as_bytes()));
    let batch = &items[1]["id"].as_str().unwrap()[6..42];
    let blob = data
        .join("queue-attachments")
        .join(hash("q"))
        .join(batch)
        .join("blobs")
        .join(hash("q"))
        .join(hash("内容"));
    std::fs::write(&blob, "损坏").unwrap();
    let reply = queue_call(
        &mut peer,
        &db,
        root,
        "queue.delete",
        json!({"queuedSubmissionId":"first"}),
    )
    .await;
    assert_eq!(reply["result"]["queue"]["data"][0]["id"], stored["id"]);
    assert_eq!(
        queue_call(&mut peer, &db, root, "queue.start", json!({})).await["error"],
        "ATTACHMENT_NOT_FOUND"
    );
    assert!(!data.join("agents/methods").exists());
    assert_eq!(
        queue_call(&mut peer, &db, root, "attachment.export", export.clone()).await["error"],
        "ATTACHMENT_NOT_FOUND"
    );
    std::fs::write(&blob, "内容").unwrap();
    let reply = queue_call(&mut peer, &db, root, "queue.start", json!({})).await;
    assert_eq!(reply["result"]["queue"]["data"], json!([]), "{reply}");
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["event"]["type"] == "turn.completed" {
            let t = &frame["event"]["payload"]["turn"];
            assert_eq!(t["status"], "completed", "{t}");
            let file = &t["items"][0]["attachments"][0];
            let history = queue_call(
                &mut peer,
                &db,
                root,
                "attachment.export",
                json!({"attachmentId":file["id"]}),
            )
            .await;
            assert_eq!(
                std::fs::read_to_string(history["result"]["path"].as_str().unwrap()).unwrap(),
                "内容"
            );
            break;
        }
    }
    assert_eq!(
        queue_call(&mut peer, &db, root, "attachment.export", export).await["error"],
        "ATTACHMENT_NOT_FOUND"
    );
    assert!(!Path::new(preview["result"]["path"].as_str().unwrap()).exists());
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn antigravity_steering_keeps_one_turn_until_the_latest_prompt_stops() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_agy_peer(&agents, "resume-agy-steer");
    db.call("task.put",json!({"id":"q","provider":"acp-antigravity-acp","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"引导","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let input =
        |text: &str| json!({"text":text,"skills":[],"images":[],"files":[],"textAttachments":[]});
    let started = queue_call(
        &mut peer,
        &db,
        root,
        "prompt.start",
        json!({"input":input("初始")}),
    )
    .await;
    let turn = started["result"]["id"].as_str().unwrap();
    let state = queue_call(&mut peer, &db, root, "session.state.read", json!({})).await;
    assert_eq!(state["result"]["canSteer"], true, "{state}");
    let steer = |text: &str| json!({"turnId":turn,"input":input(text),"idempotencyKey":text});
    assert_eq!(
        queue_call(&mut peer, &db, root, "turn.steer", steer("拒绝")).await["error"],
        "ACP_HOST_PROMPT_NOT_SUBMITTED"
    );
    let accepted = json!({"taskId":"q","turnId":turn,"status":"accepted"});
    assert_eq!(
        queue_call(&mut peer, &db, root, "turn.steer", steer("直接")).await["result"],
        accepted
    );
    let add = queue_call(
        &mut peer,
        &db,
        root,
        "queue.add",
        json!({"clientUserMessageId":"m","input":input("队列")}),
    )
    .await;
    let queued = &add["result"]["queuedSubmission"]["id"];
    assert_eq!(
        queue_call(
            &mut peer,
            &db,
            root,
            "turn.steer",
            json!({"turnId":turn,"queuedSubmissionId":queued})
        )
        .await["result"],
        accepted
    );
    let state = queue_call(&mut peer, &db, root, "session.state.read", json!({})).await;
    assert_eq!(state["result"]["foreground"], "running");
    queue_call(
        &mut peer,
        &db,
        root,
        "turn.interrupt",
        json!({"turnId":turn}),
    )
    .await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["event"]["type"] == "turn.completed" {
            let completed = &frame["event"]["payload"]["turn"];
            assert_eq!(completed["id"], turn);
            assert_eq!(completed["status"], "interrupted");
            let items = completed["items"].as_array().unwrap();
            let users: Vec<_> = items
                .iter()
                .filter(|i| i["role"] == "user")
                .map(|i| i["text"].as_str().unwrap())
                .collect();
            assert_eq!(users, ["初始", "直接", "队列"]);
            assert!(items.iter().any(|i| i["text"] == "继续执行"));
            break;
        }
    }
    assert_eq!(
        queue_call(&mut peer, &db, root, "queue.list", json!({})).await["result"]["data"],
        json!([])
    );
    assert_eq!(
        queue_call(&mut peer, &db, root, "turn.steer", steer("过期")).await["error"],
        "ACP_HOST_PROMPT_NOT_SUBMITTED"
    );
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("session/prompt").count(), 4);
    assert!(!log.contains("_session/steering"));
    peer.finish(true).await;
}

#[tokio::test]
async fn session_steering_targets_only_negotiated_running_prompt() {
    for mode in [
        "resume-steer-old",
        "resume-steer",
        "resume-steer-change",
        "resume-steer-codefree",
    ] {
        let engine = match mode {
            "resume-steer-change" => "codex",
            "resume-steer-codefree" => "acp-codefree-o",
            _ => "acp-custom",
        };
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        register_peer(&agents, engine, mode, true);
        if engine == "acp-codefree-o" {
            let account = root.join(".codefree-o/.local/share");
            std::fs::create_dir_all(&account).unwrap();
            std::fs::write(account.join("codefree.json"), "{}").unwrap();
        }
        let session = (mode != "resume-steer").then_some("hidden-session");
        db.call("task.put",json!({"id":"q","provider":engine,"projectId":null,"cwd":root,"sessionId":session,"title":"引导","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        if session.is_none() {
            let state = queue_call(&mut peer, &db, root, "session.state.read", json!({})).await;
            assert_eq!(state["result"]["canSteer"], true, "{state}");
        }
        let input = |text: &str| json!({"text":text,"skills":[],"images":[],"files":[],"textAttachments":[]});
        let started = queue_call(
            &mut peer,
            &db,
            root,
            "prompt.start",
            json!({"input":input("初始")}),
        )
        .await;
        let turn = started["result"]["id"].as_str().unwrap();
        let state = queue_call(&mut peer, &db, root, "session.state.read", json!({})).await;
        assert_eq!(
            state["result"]["canSteer"] == true,
            mode != "resume-steer-old",
            "{state}"
        );
        let steer =
            |text: &str| json!({"turnId":turn,"input":input(text),"idempotencyKey":"键 /1"});
        if mode == "resume-steer-change" {
            std::fs::create_dir_all(root.join(".codex")).unwrap();
            std::fs::write(root.join(".codex/config.toml"), "model_provider='changed'").unwrap();
            let reply = queue_call(&mut peer, &db, root, "turn.steer", steer("新路由")).await;
            assert_eq!(reply["error"], "ACP_HOST_PROMPT_NOT_SUBMITTED", "{reply}");
            assert!(
                !std::fs::read_to_string(agents.join("methods"))
                    .unwrap()
                    .contains("turn/steer")
            );
            peer.finish(true).await;
            continue;
        }
        assert_eq!(
            queue_call(
                &mut peer,
                &db,
                root,
                "turn.steer",
                json!({"turnId":"stale","input":input("过期")})
            )
            .await["error"],
            "ACP_HOST_PROMPT_NOT_SUBMITTED"
        );
        assert_eq!(
            queue_call(&mut peer, &db, root, "turn.steer", steer("拒绝")).await["error"],
            "ACP_HOST_PROMPT_NOT_SUBMITTED"
        );
        if mode == "resume-steer-old" {
            assert!(
                !std::fs::read_to_string(agents.join("methods"))
                    .unwrap()
                    .contains("turn/steer")
            );
            peer.finish(true).await;
            continue;
        }
        assert_eq!(
            queue_call(&mut peer, &db, root, "turn.steer", steer("未知")).await["error"],
            "ACP_HOST_REQUEST_FAILED"
        );
        let rejected = queue_call(
            &mut peer,
            &db,
            root,
            "queue.add",
            json!({"clientUserMessageId":"reject","input":input("拒绝")}),
        )
        .await;
        let q = &rejected["result"]["queuedSubmission"]["id"];
        assert_eq!(
            queue_call(
                &mut peer,
                &db,
                root,
                "queue.start",
                json!({"queuedSubmissionId":q,"expectedTurnId":turn})
            )
            .await["error"],
            "TURN_NOT_RUNNING"
        );
        let next = db
            .call(
                "acp.queue",
                json!({"action":"next","projectId":"temporary","taskId":"q"}),
            )
            .await
            .unwrap();
        assert!(next.get("execution").is_none());
        assert_eq!(
            queue_call(
                &mut peer,
                &db,
                root,
                "queue.delete",
                json!({"queuedSubmissionId":q})
            )
            .await["result"]["deleted"],
            true
        );
        let add = queue_call(
            &mut peer,
            &db,
            root,
            "queue.add",
            json!({"clientUserMessageId":"m","input":input("队列")}),
        )
        .await;
        let queued = add["result"]["queuedSubmission"]["id"].as_str().unwrap();
        let accepted = json!({"taskId":"q","turnId":turn,"status":"accepted"});
        assert_eq!(
            queue_call(
                &mut peer,
                &db,
                root,
                "turn.steer",
                json!({"queuedSubmissionId":queued,"turnId":turn})
            )
            .await["result"],
            accepted
        );
        let long = "文".repeat(90_000);
        for i in 0..8 {
            let mut msg = steer(&long);
            msg["idempotencyKey"] = json!(format!("long-{i}"));
            assert_eq!(
                queue_call(&mut peer, &db, root, "turn.steer", msg).await["result"],
                accepted,
                "{i}"
            );
        }
        let mut last = steer("结束");
        last["input"]["textAttachments"] = json!([{"name":"note.txt","text":"附加内容"}]);
        assert_eq!(
            queue_call(&mut peer, &db, root, "turn.steer", last).await["result"],
            accepted
        );
        loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_some() {
                peer.send(db.acp_response(frame).await).await;
            } else if frame["event"]["type"] == "turn.completed" {
                let items = &frame["event"]["payload"]["turn"]["items"];
                assert_eq!(items.as_array().unwrap().len(), 11);
                assert_eq!(items[10]["attachments"][0]["name"], "note.txt");
                let part = &items[9];
                let file = queue_call(
                    &mut peer,
                    &db,
                    root,
                    "attachment.export",
                    json!({"attachmentId":part["attachments"][0]["id"]}),
                )
                .await;
                let suffix =
                    std::fs::read_to_string(file["result"]["path"].as_str().unwrap()).unwrap();
                assert_eq!(
                    format!("{}{}", part["text"].as_str().unwrap(), suffix),
                    long
                );
                assert_eq!(
                    items[1]["id"],
                    format!("acp:message:user:steer:queue:{turn}:{queued}")
                );
                assert_eq!(
                    items[10]["id"],
                    format!("acp:message:user:steer:direct:{turn}:%E9%94%AE%20%2F1")
                );
                break;
            }
        }
        assert_eq!(
            queue_call(&mut peer, &db, root, "queue.list", json!({})).await["result"]["data"],
            json!([])
        );
        assert_eq!(
            std::fs::read_to_string(agents.join("methods"))
                .unwrap()
                .matches("session/prompt")
                .count(),
            1
        );
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn application_generation_is_private_bounded_and_cancellable() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = root.join("宿主 data/agents");
    register_peer(&dir, "acp-custom", "settings-generation", true);
    let file = root.join("宿主 data/settings/acp-custom.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let defaults = json!({"version":1,"configured":true,"values":{"pick":"a"}}).to_string();
    std::fs::write(&file, &defaults).unwrap();
    let mut peer = Peer::new(root);
    let mut prefs =
        codexly_service::local_catalog::application_preferences::contract().unwrap()["defaults"]
            .clone();
    prefs["defaultAgent"] = json!("acp-custom");
    prefs["defaultModel"] = json!("b");
    let make = |purpose: &str, text: &str| {
        let mut frame = start(root, 88, "temporary");
        frame["method"] = json!("application.generate");
        frame["params"] = json!({"preferences":prefs,"request":{"purpose":purpose,"text":text}});
        frame
    };
    let mut invalid = make("title", "素材");
    invalid["params"]["request"]["cwd"] = json!("/private");
    for frame in [invalid, make("optimize", "素材"), make("commit", " ")] {
        peer.send(frame).await;
        assert!(peer.read().await["error"].is_string());
    }
    assert!(!dir.join("methods").exists());
    // 两次生成停在目录登记。第三次等待，第四次排队期间取消，只有等到名额的请求可以发送素材。
    let mut pending = Vec::new();
    for id in 90..92 {
        let mut frame = make("title", "素材");
        frame["id"] = json!(id);
        peer.send(frame).await;
        let register = peer.read().await;
        assert_eq!(register["operation"], "acp.session.background");
        pending.push((id, register));
    }
    peer.send(make("commit", "素材")).await;
    let mut cancelled = make("title", "已取消的素材");
    cancelled["id"] = json!(89);
    peer.send(cancelled).await;
    peer.send(json!({"cancelId":89})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":89,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    for (id, register) in pending {
        peer.send(json!({"cancelId":id})).await;
        peer.send(db.acp_response(register).await).await;
        assert_eq!(
            peer.read().await,
            json!({"id":id,"error":"ACP_HOST_REQUEST_FAILED"})
        );
        if id == 90 {
            let waiting = peer.read().await;
            assert_eq!(waiting["operation"], "acp.session.background");
            peer.send(db.acp_response(waiting).await).await;
            assert_eq!(peer.read().await, json!({"id":88,"result":"feat: 变更"}));
        }
    }
    let log = || std::fs::read_to_string(dir.join("methods")).unwrap();
    for (purpose, text, expected) in [
        ("title", "素材", Some("整理 任务")),
        ("optimize", "素材", Some("优化结果")),
        ("commit", "素材", Some("feat: 变更")),
        ("commit", "素材拒绝", None),
        ("commit", "素材越界", None),
        ("commit", "素材多字段", None),
        ("commit", "素材等待", None),
        ("commit", "素材登记失败", None),
    ] {
        let mut frame = make(purpose, text);
        frame["params"]["preferences"]["promptOptimizationEnabled"] = json!(true);
        peer.send(frame).await;
        let register = peer.read().await;
        assert_eq!(
            register["operation"], "acp.session.background",
            "{register}"
        );
        assert!(log().ends_with("session/new\n"));
        if text.ends_with("登记失败") {
            peer.send(json!({"catalogId":register["catalogId"],"error":"failed"}))
                .await;
        } else {
            peer.send(db.acp_response(register).await).await;
        }
        if text.ends_with("等待") {
            timeout(Duration::from_secs(5), async {
                while !log().ends_with("session/prompt\n") {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            peer.send(json!({"cancelId":88})).await;
        }
        let reply = peer.read().await;
        assert_eq!(reply["id"], 88, "{reply}");
        if let Some(expected) = expected {
            assert_eq!(reply["result"], expected, "{reply}");
        } else {
            assert_eq!(reply["error"], "ACP_HOST_REQUEST_FAILED", "{reply}");
        }
        assert!(log().ends_with("session/close\n"));
    }
    assert_eq!(log().matches("session/prompt").count(), 8);
    assert!(log().contains("session/cancel\nsession/close"));
    assert!(!root.join("宿主 data/history").exists());
    assert_eq!(std::fs::read_to_string(file).unwrap(), defaults);
    assert_eq!(
        db.call(
            "acp.session.background.list",
            json!({"engine":"acp-custom"})
        )
        .await
        .unwrap(),
        json!(["hidden-session"])
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn automatic_title_respects_late_catalog_changes() {
    for change in ["none", "rename", "archive", "delete", "disabled", "legacy"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let dir = root.join("宿主 data/agents");
        register_peer(&dir, "acp-custom", "resume-rewind-ok", true);
        register_peer(&dir, "acp-helper", "settings-generation", true);
        let defaults = &codexly_service::local_catalog::application_preferences::contract()
            .unwrap()["defaults"];
        if change == "legacy" {
            std::fs::write(root.join("agent-settings.json"),json!({"version":1,"global":{"defaultAgent":"acp-helper","commitMessageModel":"b"}}).to_string()).unwrap();
        } else {
            db.call("app.preferences.patch",json!({"baseline":defaults,"changes":{"defaultAgent":"acp-helper","defaultModel":"b","autoTaskTitleEnabled":change!="disabled"}})).await.unwrap();
        }
        db.call("task.put",json!({"id":"q","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        let mut frame = start(root, 88, "temporary");
        frame["method"] = json!("prompt.start");
        frame["params"] = json!({"taskId":"q","input":{"text":"  素材\n后续行","images":[],"files":[],"skills":[],"textAttachments":[]}});
        peer.send(frame.clone()).await;
        let mut held = None;
        let mut completed = false;
        let mut preferences = false;
        while !completed
            || if change == "disabled" {
                !preferences
            } else {
                held.is_none()
            }
        {
            let f = peer.read().await;
            if f["operation"] == "acp.session.background" {
                held = Some(f);
            } else if f.get("catalogId").is_some() {
                preferences |= f["operation"] == "app.preferences.read";
                assert!(change != "disabled" || f["operation"] != "acp.title.claim");
                peer.send(db.acp_response(f).await).await;
            } else if f["event"]["type"] == "turn.completed" {
                assert_eq!(f["event"]["payload"]["turn"]["status"], "completed");
                completed = true;
                assert_eq!(
                    db.call("task.read", json!({"id":"q"})).await.unwrap()["preview"],
                    "素材"
                );
            } else {
                assert!(f.get("error").is_none(), "{f}");
            }
        }
        // 阻塞独立会话登记直到主回合落盘，再模拟另一端对同一目录的操作。
        match change {
            "rename" => {
                db.call("task.patch", json!({"id":"q","title":"手动"}))
                    .await
                    .unwrap();
            }
            "archive" => {
                db.call("task.patch", json!({"id":"q","archived":true}))
                    .await
                    .unwrap();
            }
            "delete" => {
                db.call("task.remove", json!({"id":"q"})).await.unwrap();
            }
            "disabled" => {
                // 首发时关闭，续聊前开启，也不能拿第二条消息补领标题或覆盖预览。
                db.call(
                    "app.preferences.patch",
                    json!({"changes":{"autoTaskTitleEnabled":true}}),
                )
                .await
                .unwrap();
                frame["id"] = json!(89);
                frame["params"]["input"]["text"] = json!("续聊");
                peer.send(frame).await;
                loop {
                    let f = peer.read().await;
                    assert!(f.get("error").is_none(), "{f}");
                    if f["event"]["type"] == "turn.completed" {
                        assert_eq!(f["event"]["payload"]["turn"]["status"], "completed");
                        break;
                    }
                    if f.get("catalogId").is_some() {
                        assert!(!matches!(
                            f["operation"].as_str(),
                            Some("acp.title.claim" | "app.preferences.read" | "task.preview")
                        ));
                        peer.send(db.acp_response(f).await).await;
                    }
                }
                continue;
            }
            _ => (),
        }
        peer.send(db.acp_response(held.unwrap()).await).await;
        loop {
            let f = peer.read().await;
            if f["operation"] == "acp.title.finish" {
                assert_eq!(f["payload"]["title"], "整理 任务");
                peer.send(db.acp_response(f).await).await;
                break;
            }
            assert!(f.get("catalogId").is_some(), "{f}");
            peer.send(db.acp_response(f).await).await;
        }
        let row = db.call("task.read", json!({"id":"q"})).await.unwrap();
        match change {
            "rename" => assert_eq!(row["title"], "手动"),
            "archive" => assert_eq!(row["title"], ""),
            "delete" => assert!(row.is_null()),
            _ => {
                assert_eq!(row["title"], "整理 任务");
                assert_eq!(
                    peer.read().await,
                    json!({"projectId":"temporary","event":{"provider":"acp-custom","type":"task.metadata_changed","taskId":"q","payload":{"title":"整理 任务"}}})
                );
            }
        }
    }
}

#[tokio::test]
async fn task_management_persists_before_events_and_hides_deleted_sessions() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-management", true);
    let mut peer = Peer::new(root);
    db.call("task.put",json!({"id":"t","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"旧","pinned":false,"archived":false,"updatedAt":1,"status":"active"})).await.unwrap();
    let task = json!({"taskId":"t"});
    for (project, method, params) in [
        ("other", "task.pin", json!({"taskId":"t","pinned":true})),
        ("temporary", "task.archive", task.clone()),
        ("temporary", "task.delete", task.clone()),
        ("temporary", "task.pin", json!({"taskId":"t","pinned":1})),
        (
            "temporary",
            "task.delete",
            json!({"taskId":"t","extra":true}),
        ),
        (
            "temporary",
            "task.rename",
            json!({"taskId":"t","title":" "}),
        ),
        (
            "temporary",
            "task.rename",
            json!({"taskId":"t","title":"空"}),
        ),
    ] {
        let reply = task_request(&mut peer, &db, root, project, method, params).await;
        assert_eq!(reply["error"], "ACP_HOST_REQUEST_FAILED", "{reply}");
    }
    assert_eq!(
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.rename",
            json!({"taskId":"t","title":" 旧 "})
        )
        .await,
        json!({"id":1,"result":null})
    );
    db.call("task.patch", json!({"id":"t","status":"idle"}))
        .await
        .unwrap();
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"t"));
    let dir = base.join("history").join(&key);
    let blobs = base.join("history/task-attachments/blobs").join(&key);
    for path in [&dir, &blobs] {
        std::fs::create_dir_all(path).unwrap();
    }
    let journal = base
        .join("session-initialization")
        .join(format!("{key}.json"));
    std::fs::create_dir_all(journal.parent().unwrap()).unwrap();
    std::fs::write(&journal, "{}").unwrap();
    let lease = format!(
        "history-cache:{}",
        codexly_service::local_catalog::project_path(&dir.canonicalize().unwrap())
    );
    assert_eq!(
        db.call(
            "acp.storage.claim",
            json!({"key":lease,"owner":"busy","pid":std::process::id(),"expectedOwner":null})
        )
        .await
        .unwrap(),
        true
    );
    let blocked = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.delete",
        task.clone(),
    )
    .await;
    assert_eq!(blocked["error"], "ACP_HOST_REQUEST_FAILED");
    assert!(dir.exists() && blobs.exists() && journal.exists());
    assert_eq!(
        db.call("acp.storage.release", json!({"key":lease,"owner":"busy"}))
            .await
            .unwrap(),
        true
    );
    for (method, params, kind, payload) in [
        (
            "task.rename",
            json!({"taskId":"t","title":" 新 "}),
            "task.metadata_changed",
            json!({"title":"新!"}),
        ),
        (
            "task.pin",
            json!({"taskId":"t","pinned":true}),
            "task.metadata_changed",
            json!({}),
        ),
        (
            "task.archive",
            task.clone(),
            "task.removed",
            json!({"reason":"archived"}),
        ),
        (
            "task.unarchive",
            task.clone(),
            "task.metadata_changed",
            json!({}),
        ),
        (
            "task.delete",
            task,
            "task.removed",
            json!({"reason":"deleted"}),
        ),
    ] {
        let event = task_request(&mut peer, &db, root, "temporary", method, params).await;
        assert_eq!(
            event,
            json!({"projectId":"temporary","event":{"provider":"acp-custom","type":kind,"taskId":"t","payload":payload}}),
            "{method}"
        );
        let row = db.call("task.read", json!({"id":"t"})).await.unwrap();
        if method == "task.delete" {
            assert!(row.is_null());
        } else {
            assert_eq!(row["title"], "新!");
            assert_eq!(row["archived"], method == "task.archive");
        }
        let reply = peer.task_reply(&db).await;
        let result = if matches!(method, "task.pin" | "task.unarchive") {
            json!({"id":"t","engine":"acp-custom","projectId":"temporary","workspacePath":root,"updatedAt":"1970-01-01T00:00:01.000Z","title":"新!","pinned":true})
        } else {
            Value::Null
        };
        assert_eq!(reply, json!({"id":1,"result":result}));
    }
    assert!(!dir.exists() && !blobs.exists() && !journal.exists());
    assert_eq!(
        db.call(
            "acp.session.background.list",
            json!({"engine":"acp-custom"})
        )
        .await
        .unwrap(),
        json!(["hidden-session"])
    );
    timeout(Duration::from_secs(5), async {
        while !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("session/delete")
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    peer.finish(true).await;
}

#[tokio::test]
async fn session_unsubscribe_and_unsupported_extensions_preserve_acp_contract() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume", true);
    db.call("task.put",json!({"id":"bound","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let task = json!({"taskId":"bound"});
    let memory = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.memory",
        task.clone(),
    )
    .await;
    assert_eq!(
        memory["result"],
        json!({"status":"unsupported","summary":null})
    );
    for method in [
        "session.stop",
        "session.background.cancel",
        "session.mcp",
        "session.reload",
        "session.terminals",
        "session.terminate",
        "session.compact",
        "session.review",
        "session.feedback",
    ] {
        let reply=task_request(&mut peer,&db,root,"temporary",method,json!({"taskId":"bound","input":{"taskId":"bound"},"terminalId":"terminal","target":{"type":"terminal","terminalId":"terminal"}})).await;
        assert_eq!(reply["error"], "ACP_HOST_REQUEST_FAILED", "{method}");
    }
    assert!(!agents.join("methods").exists());
    let lease = json!({"taskId":"bound","leaseId":"a"});
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.retain",
        lease.clone(),
    )
    .await;
    let loaded = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        task.clone(),
    )
    .await;
    assert!(loaded["result"].is_array());
    for status in ["unsubscribed", "notLoaded"] {
        let reply = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.unsubscribe",
            task.clone(),
        )
        .await;
        assert_eq!(reply["result"], json!({"taskId":"bound","status":status}));
    }
    assert_eq!(
        std::fs::read_to_string(agents.join("methods")).unwrap(),
        "initialize\nsession/resume\nsession/close\n"
    );
    task_request(&mut peer, &db, root, "temporary", "task.release", lease).await;
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn task_delete_reports_cleanup_failure_without_following_attachment_symlinks() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let mut peer = Peer::new(root);
    db.call("task.put",json!({"id":"t","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"旧","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let base = root.join("宿主 data/history");
    std::fs::create_dir_all(&base).unwrap();
    let outside = root.join("outside");
    use sha2::{Digest, Sha256};
    let protected = outside
        .join("blobs")
        .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            b"t",
        )));
    std::fs::create_dir_all(&protected).unwrap();
    std::os::unix::fs::symlink(&outside, base.join("task-attachments")).unwrap();
    let event = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.delete",
        json!({"taskId":"t"}),
    )
    .await;
    assert_eq!(event["event"]["payload"]["reason"], "deleted");
    let release = peer.read().await;
    assert_eq!(release["operation"], "acp.storage.release");
    peer.send(db.acp_response(release).await).await;
    assert_eq!(peer.read().await["error"], "ACP_HOST_REQUEST_FAILED");
    assert!(protected.exists());
    assert!(
        db.call("task.read", json!({"id":"t"}))
            .await
            .unwrap()
            .is_null()
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn search_occurrences_replays_cold_history_once_and_reopens_the_hit_page() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "load-text", true);
    db.call("task.put",json!({"id":"cold","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let method = "search.occurrences";
    let mut params = json!({"taskId":"cold","input":{"query":" 回复🙂 "},"limit":30});
    let first = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert_eq!(first["result"]["data"].as_array().unwrap().len(), 20);
    params["input"]["cursor"] = first["result"]["nextCursor"].clone();
    let older = task_request(&mut peer, &db, root, "temporary", method, params).await;
    let data = older["result"]["data"].as_array().unwrap();
    assert_eq!(data.len(), 2);
    assert!(older["result"]["nextCursor"].is_null());
    assert_eq!(data[0]["turnId"], "acp:history:user-0");
    assert_eq!(data[0]["snippetMatchRange"], json!({"start":0,"end":4}));
    let opened = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"cold","cursor":data[0]["turnCursor"]}),
    )
    .await;
    assert_eq!(
        opened["result"]["turns"][0]["items"][1]["id"],
        data[0]["itemId"]
    );
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/load")
            .count(),
        1
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn search_occurrences_binds_cursor_to_visible_committed_messages() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    db.call("task.put",json!({"id":"t","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"t"));
    let dir = root.join("宿主 data/history").join(key);
    std::fs::create_dir_all(&dir).unwrap();
    let generation = uuid::Uuid::new_v4().to_string();
    let turn = json!({"id":"old","items":[{"id":"hidden","type":"reasoning","text":"秘密"},{"id":"tool","type":"tool","name":"shell","text":"秘密"},{"id":"m","type":"message","text":"🙂İ Foo FOO"}]});
    let mut data = format!("{turn}\n");
    let recent = json!({"id":"recent","items":[{"id":"r","type":"message","text":"近期"}]});
    data.push_str(&format!("{recent}\n").repeat(20));
    std::fs::write(
        dir.join("current"),
        json!({"generation":generation,"end":data.len()}).to_string(),
    )
    .unwrap();
    std::fs::write(
        dir.join(format!("{generation}.jsonl")),
        format!("{data}{turn}\n"),
    )
    .unwrap();
    let mut peer = Peer::new(root);
    let method = "search.occurrences";
    let mut params = json!({"taskId":"t","input":{"query":"foo"},"limit":1});
    let first = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    let hit = &first["result"]["data"][0];
    assert_eq!(hit["turnId"], "old", "{first}");
    assert_eq!(hit["snippet"], "🙂İ Foo FOO");
    assert_eq!(hit["snippetMatchRange"], json!({"start":4,"end":7}));
    let cursor = &first["result"]["nextCursor"];
    params["input"]["cursor"] = cursor.clone();
    let second = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert_eq!(
        second["result"]["data"][0]["snippetMatchRange"],
        json!({"start":8,"end":11})
    );
    assert_eq!(second["result"]["nextCursor"], Value::Null);
    let hidden = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        method,
        json!({"taskId":"t","input":{"query":"秘密"},"limit":30}),
    )
    .await;
    assert_eq!(hidden["result"], json!({"data":[],"nextCursor":null}));
    let mut forged: Value = serde_json::from_str(cursor.as_str().unwrap()).unwrap();
    forged["task"] = json!("other");
    for (project, p) in [
        ("other", params.clone()),
        (
            "temporary",
            json!({"taskId":"t","input":{"query":"foo","cursor":forged.to_string()},"limit":1}),
        ),
        (
            "temporary",
            json!({"taskId":"t","input":{"query":"bar","cursor":cursor},"limit":30}),
        ),
        (
            "temporary",
            json!({"taskId":"t","input":{"query":"foo","cursor":"bad"},"limit":30}),
        ),
        (
            "temporary",
            json!({"taskId":"t","input":{"query":"foo","extra":1},"limit":30}),
        ),
        (
            "temporary",
            json!({"taskId":"t","input":{"query":"🙂".repeat(513)},"limit":1}),
        ),
        (
            "temporary",
            json!({"taskId":"t","input":{"query":" "},"limit":1}),
        ),
        (
            "temporary",
            json!({"taskId":"t","input":{"query":"foo"},"limit":2}),
        ),
    ] {
        let reply = task_request(&mut peer, &db, root, project, method, p).await;
        assert_eq!(reply["error"], "ACP_HOST_REQUEST_FAILED", "{reply}");
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn legacy_validators_distinguish_global_task_and_turn_permissions() {
    let tmp = tempfile::tempdir().unwrap();
    let mut peer = Peer::new(tmp.path());
    let task = json!({"model":"default","sandboxMode":"workspace-write","approvalPolicy":"untrusted","approvalsReviewer":"user","reasoningEffort":""});
    let mut project = task.clone();
    project["fastMode"] = json!(false);
    let mut global = project.clone();
    global.as_object_mut().unwrap().extend(json!({
        "approvalPolicy":"on-request","defaultModel":"default","modelContextWindow":null,"commitMessagePrompt":"",
        "followUpBehavior":"queue","defaultOpenAppId":"zed","pet":{"enabled":false,"selectedPetId":null}
    }).as_object().unwrap().clone());
    let mut options = task.clone();
    options["approvalPolicy"] = json!({"granular":{"mcp_elicitations":true,"request_permissions":true,"rules":false,"sandbox_approval":true,"skill_approval":false}});
    options["goalMode"] = json!(true);
    let turn = json!({"input":{"type":"prompt","text":"","skills":[],"attachments":[{"id":"x"}]},"options":options});
    for (method, params, field, invalid) in [
        (
            "validate.global",
            &global,
            "/approvalPolicy",
            json!("untrusted"),
        ),
        (
            "validate.global",
            &global,
            "/modelContextWindow",
            json!(9007199254740992u64),
        ),
        (
            "validate.global",
            &global,
            "/defaultOpenAppId",
            json!("system-default"),
        ),
        ("validate.project", &project, "/fastMode", Value::Null),
        ("validate.task", &task, "/sandboxMode", json!("unknown")),
        ("validate.turn", &turn, "/input/attachments", json!([])),
        ("validate.turn", &turn, "/options/goalMode", json!(false)),
        (
            "validate.turn",
            &turn,
            "/options/approvalPolicy/granular/rules",
            json!(0),
        ),
    ] {
        let mut bad = params.clone();
        *bad.pointer_mut(field).unwrap() = invalid;
        let mut extra = params.clone();
        extra["extra"] = json!(false);
        for (value, expected) in [(params, true), (&bad, false), (&extra, false)] {
            peer.send(json!({"id":1,"method":method,"params":value}))
                .await;
            assert_eq!(
                peer.read().await,
                json!({"id":1,"result":expected}),
                "{method} {field}"
            );
        }
    }
    let mut skills = start(tmp.path(), 1, "temporary");
    skills["method"] = json!("project.skills");
    skills["params"] = json!({});
    peer.send(skills).await;
    assert_eq!(peer.read().await["error"], "ACP_HOST_REQUEST_FAILED");
    peer.finish(true).await;
}

#[tokio::test]
async fn global_instructions_detect_stale_targets_and_roll_back_failed_catalog_updates() {
    use std::fs;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    for engine in ["codex", "acp-antigravity-acp", "acp-custom"] {
        register_peer(&agents, engine, "normal", true);
    }
    let codex = root.join(".codex/AGENTS.md");
    let gemini = root.join(".gemini/GEMINI.md");
    fs::create_dir_all(codex.parent().unwrap()).unwrap();
    fs::write(&codex, "initial").unwrap();
    let mut peer = Peer::new(root);
    let targets = "application.instructions.targets";
    let save = "application.instructions.save";
    let first = task_request(&mut peer, &db, root, "temporary", targets, json!({})).await;
    let files = first["result"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    let expected = codexly_service::local_catalog::project_path(&root.canonicalize().unwrap());
    assert!(files.iter().all(|f| f.get("revision").is_none()
        && Path::new(f["path"].as_str().unwrap()).starts_with(&expected)));
    assert_eq!(first["result"]["unsupported"], json!(["local"]));
    let original = "\u{feff}外部指令\r\n保留空格  ";
    fs::write(&codex, original).unwrap();
    let stale = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        save,
        json!({"version":first["result"]["version"],"content":"失效"}),
    )
    .await;
    assert_eq!(stale["error"], "ACP_HOST_REQUEST_FAILED");
    assert_eq!(fs::read_to_string(&codex).unwrap(), original);
    assert!(!gemini.exists());
    let next = task_request(&mut peer, &db, root, "temporary", targets, json!({})).await;
    let params = json!({"version":next["result"]["version"],"content":"第一行\n第二行"});
    let saved = task_request(&mut peer, &db, root, "temporary", save, params).await;
    assert_eq!(
        saved["result"]["globalInstructions"], "第一行\n第二行",
        "{saved}"
    );
    let block = "<!-- codexly:global-instructions:start -->\n第一行\n第二行\n<!-- codexly:global-instructions:end -->\n";
    let written = format!("{original}\r\n\r\n{}", block.replace('\n', "\r\n"));
    assert_eq!(fs::read_to_string(&codex).unwrap(), written);
    assert_eq!(fs::read_to_string(&gemini).unwrap(), block);
    let current = task_request(&mut peer, &db, root, "temporary", targets, json!({})).await;
    let mut request = start(root, 1, "temporary");
    request["method"] = json!(save);
    request["params"] = json!({"version":current["result"]["version"],"content":""});
    peer.send(request).await;
    let mut failed = false;
    loop {
        let frame = peer.read().await;
        if frame["operation"] == "app.preferences.patch" {
            assert_eq!(fs::read_to_string(&codex).unwrap(), original);
            assert_eq!(fs::read_to_string(&gemini).unwrap(), "");
            failed = true;
            peer.send(json!({"catalogId":frame["catalogId"],"error":"injected failure"}))
                .await;
        } else if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else {
            assert_eq!(frame["error"], "ACP_HOST_REQUEST_FAILED");
            break;
        }
    }
    assert!(failed);
    assert_eq!(fs::read_to_string(&codex).unwrap(), written);
    assert_eq!(fs::read_to_string(&gemini).unwrap(), block);
    assert_eq!(
        db.call("app.preferences.read", json!({})).await.unwrap(),
        saved["result"]
    );
    assert!(!agents.join("methods").exists());
    peer.finish(true).await;
}

#[tokio::test]
async fn first_prompt_keeps_new_session_until_delivery() {
    for engine in ["codex", "acp-custom"] {
        first_prompt(engine).await;
    }
}

async fn first_prompt(engine: &str) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, engine, "resume-missing", true);
    let settings = root.join("宿主 data/settings");
    std::fs::create_dir_all(&settings).unwrap();
    std::fs::write(
        settings.join(format!("{engine}.json")),
        json!({"version":1,"configured":true,"values":if engine=="codex"{json!({"model":"beta"})}else{json!({"pick":"b"})}}).to_string(),
    )
    .unwrap();
    db.call("task.put",json!({"id":"t","provider":engine,"projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let mut request = start(root, 1, "temporary");
    request["method"] = json!("turn.start");
    request["params"] = json!({"taskId":"t","input":{"text":"第一条","skills":[],"files":[],"images":[],"textAttachments":[]},"options":{"approvalPolicy":"on-request","approvalsReviewer":"user","model":if engine=="codex"{"beta"}else{"b"},"reasoningEffort":"","sandboxMode":"workspace-write"}});
    // 在附件归属校验未完成时发送。预览失败也不能让空闲任务拒绝正常提交。
    if engine == "codex" {
        let mut preview = start(root, 2, "temporary");
        preview["method"] = json!("attachment.export");
        preview["params"] = json!({"taskId":"t","attachmentId":"missing"});
        peer.send(preview).await;
        let lookup = peer.read().await;
        assert!(lookup.get("catalogId").is_some());
        peer.send(request).await;
        peer.send(db.acp_response(lookup).await).await;
    } else {
        peer.send(request).await;
    }
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["id"] == 2 {
            assert_eq!(frame["error"], "ATTACHMENT_NOT_FOUND");
        } else if frame["event"]["type"] == "turn.completed" {
            break;
        } else {
            assert!(frame.get("error").is_none(), "{frame}");
        }
    }
    if engine == "codex" {
        // 终态后即使页面刚退订，马上切回也应复用已确认的会话和模型。
        let page = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"t","summary":true,"localOnly":false}),
        )
        .await;
        assert_eq!(page["result"]["writeAccess"], "writable");
        assert_eq!(
            page["result"]["acpSession"]["configOptions"][0]["currentValue"],
            "beta"
        );
    }
    peer.finish(true).await;
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("initialize").count(), 1, "{log}");
    assert_eq!(
        log.matches(if engine == "codex" {
            "thread/start"
        } else {
            "session/new"
        })
        .count(),
        1,
        "{log}"
    );
    assert_eq!(
        log.matches(if engine == "codex" {
            "turn/start"
        } else {
            "session/prompt"
        })
        .count(),
        1,
        "{log}"
    );
    assert!(
        !log.contains("session/resume") && !log.contains("thread/resume"),
        "{log}"
    );
}

#[tokio::test]
async fn codex_missing_unsent_session_rebinds_once_across_catalog_interruption() {
    use sha2::{Digest, Sha256};
    for fault in [
        "none",
        "read",
        "config",
        "pending-read",
        "race",
        "auth",
        "auth-resume",
        "overload",
        "unknown",
        "reject",
        "lost-reply",
        "sent",
        "history",
        "evicted",
        "other",
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        register_peer(
            &agents,
            "codex",
            match fault {
                "other" => "resume-missing-other",
                "auth" => "resume-missing-auth",
                "auth-resume" => "resume-missing-auth-resume",
                "overload" => "resume-missing-overload",
                "unknown" => "resume-missing-unknown",
                _ => "resume-missing",
            },
            true,
        );
        db.call("task.put",json!({"id":"t","provider":"codex","projectId":null,"cwd":root,"sessionId":"lost","title":"手动标题","pinned":true,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"t"));
        let file = base
            .join("session-initialization")
            .join(format!("{key}.json"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let mut record = json!({"version":1,"taskId":"t","provider":"codex","projectId":null,"cwd":root,"sessionId":"lost","phase":"done"});
        if fault != "sent" {
            record["firstPromptUnsent"] = json!(true);
            record["settings"] = json!({"version":1,"configured":true,"values":{"model":"beta"}});
        }
        if fault == "pending-read" {
            record["phase"] = json!("pending");
            record["sessionId"] = json!("hidden-session");
            record["replacesSessionId"] = json!("lost");
        }
        std::fs::write(&file, record.to_string()).unwrap();
        if matches!(fault, "history" | "evicted") {
            let dir = base.join("history").join(&key);
            std::fs::create_dir_all(&dir).unwrap();
            if fault == "history" {
                std::fs::write(
                    dir.join("current"),
                    json!({"generation":uuid::Uuid::new_v4().to_string(),"end":200}).to_string(),
                )
                .unwrap();
            } else {
                std::fs::write(dir.join("cache-evicted"), "").unwrap();
            }
        }
        let mut peer = Peer::new(root);
        if matches!(fault, "read" | "config" | "pending-read") {
            let method = if fault == "config" {
                "session.config.read"
            } else {
                "task.read"
            };
            let reply = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                method,
                json!({"taskId":"t"}),
            )
            .await;
            if fault == "config" {
                assert_eq!(reply["result"][0]["currentValue"], "beta", "{reply}");
            } else {
                assert_eq!(reply["result"]["turns"], json!([]), "{reply}");
            }
            assert_eq!(
                db.call("task.read", json!({"id":"t"})).await.unwrap()["sessionId"],
                "hidden-session"
            );
        }
        let mut request = start(root, 1, "temporary");
        request["method"] = json!("turn.start");
        request["params"] = json!({"taskId":"t","input":{"text":"第一条","skills":[],"files":[],"images":[],"textAttachments":[]},"options":{"approvalPolicy":"on-request","approvalsReviewer":"user","model":"beta","reasoningEffort":"","sandboxMode":"workspace-write"}});
        let mut attempts = 0;
        let mut completed = false;
        for attempt in 0..=1 {
            peer.send(request.clone()).await;
            loop {
                let frame = peer.read().await;
                if frame.get("catalogId").is_some() {
                    if frame["operation"] == "acp.session.rebind" {
                        attempts += 1;
                        assert_eq!(
                            frame["payload"],
                            json!({"id":"t","expectedSessionId":"lost","sessionId":"hidden-session"})
                        );
                        let pending: Value =
                            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
                        assert_eq!(pending["replacesSessionId"], "lost");
                        assert_eq!(pending["phase"], "pending");
                        if fault == "race" {
                            // 模拟另一个进程先完成改绑，当前宿主必须停止发送。
                            assert_eq!(db.call("acp.session.rebind",json!({"id":"t","expectedSessionId":"lost","sessionId":"other-session"})).await.unwrap(),true);
                        }
                        if attempt == 0 && matches!(fault, "reject" | "lost-reply") {
                            if fault == "lost-reply" {
                                assert_eq!(db.acp_response(frame.clone()).await["result"], true);
                            }
                            peer.send(
                                json!({"catalogId":frame["catalogId"],"error":"interrupted"}),
                            )
                            .await;
                            continue;
                        }
                    }
                    peer.send(db.acp_response(frame).await).await;
                } else if frame["event"]["type"] == "turn.completed" {
                    completed = true;
                    break;
                } else if frame.get("error").is_some() {
                    break;
                }
            }
            if attempt == 0 && matches!(fault, "reject" | "lost-reply") {
                assert_eq!(attempts, 1, "{fault}");
                assert!(
                    !std::fs::read_to_string(agents.join("methods"))
                        .unwrap()
                        .contains("turn/start")
                );
                peer.finish(true).await;
                peer = Peer::new(root);
            } else {
                break;
            }
        }
        peer.finish(true).await;
        let success = matches!(
            fault,
            "none" | "reject" | "lost-reply" | "read" | "config" | "pending-read"
        );
        let log = std::fs::read_to_string(agents.join("methods")).unwrap_or_default();
        assert_eq!(completed, success, "{fault} {log}");
        assert_eq!(
            log.matches("thread/start").count(),
            usize::from(
                (success && fault != "pending-read")
                    || matches!(fault, "race" | "auth" | "overload" | "unknown")
            ),
            "{fault}"
        );
        assert_eq!(
            log.matches("turn/start").count(),
            usize::from(success),
            "{fault}"
        );
        let row = db.call("task.read", json!({"id":"t"})).await.unwrap();
        assert_eq!(
            row["sessionId"],
            if success {
                "hidden-session"
            } else if fault == "race" {
                "other-session"
            } else {
                "lost"
            }
        );
        assert_eq!(row["title"], "手动标题");
        assert_eq!(row["pinned"], true);
        let saved: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        if success {
            assert!(saved.get("firstPromptUnsent").is_none());
        } else if fault == "race" {
            assert_eq!(saved["phase"], "pending");
            assert_eq!(saved["sessionId"], "hidden-session");
        } else if fault == "unknown" {
            assert_eq!(saved["phase"], "creating");
            assert_eq!(saved["replacesSessionId"], "lost");
        } else {
            assert_eq!(saved, record);
        }
    }
}

#[tokio::test]
async fn evicted_history_replays_before_configuration_or_prompt() {
    use sha2::{Digest, Sha256};
    for method in ["session.config.read", "session.config.write", "turn.start"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        register_peer(&agents, "acp-custom", "resume-evicted", true);
        db.call("task.put",json!({"id":"t","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"手动标题","pinned":true,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"t"));
        let dir = base.join("history").join(key);
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("cache-evicted");
        std::fs::write(&marker, []).unwrap();
        let params = match method {
            "session.config.read" => json!({"taskId":"t"}),
            "session.config.write" => json!({"taskId":"t","configId":"pick","value":"b"}),
            _ => {
                json!({"taskId":"t","input":{"text":"第一条","skills":[],"files":[],"images":[],"textAttachments":[]},"options":{"approvalPolicy":"on-request","approvalsReviewer":"user","model":"a","reasoningEffort":"","sandboxMode":"workspace-write"}})
            }
        };
        let mut peer = Peer::new(root);
        let reply = task_request(&mut peer, &db, root, "temporary", method, params).await;
        assert!(reply.get("error").is_none(), "{method} {reply}");
        if method == "turn.start" {
            loop {
                let frame = peer.read().await;
                if frame["event"]["type"] == "turn.completed" {
                    assert_eq!(
                        frame["event"]["payload"]["turn"]["status"], "completed",
                        "{frame}"
                    );
                    break;
                }
                if frame.get("catalogId").is_some() {
                    peer.send(db.acp_response(frame).await).await;
                }
            }
        } else {
            assert_eq!(
                reply["result"][1]["currentValue"],
                if method == "session.config.read" {
                    "a"
                } else {
                    "b"
                }
            );
        }
        assert!(!marker.exists());
        let page = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"t","localOnly":true}),
        )
        .await;
        assert_eq!(page["result"]["turns"][0]["items"][0]["text"], "重复问题");
        let log = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert!(
            log.starts_with(
                "initialize\nsession/load\nsession/close\ninitialize\nsession/resume\n"
            ),
            "{log}"
        );
        assert_eq!(
            log.matches("session/prompt").count(),
            usize::from(method == "turn.start")
        );
        assert!(!log.contains("session/new"));
        peer.finish(true).await;
    }
}

#[tokio::test]
#[ignore = "使用真实 30 秒空闲时钟，单独验证进程和缓存租约回收"]
async fn detached_session_expires_and_releases_cache() {
    verify_detached_release("resume-warm").await;
}

#[tokio::test]
async fn detached_session_crash_releases_cache_without_waiting_for_expiry() {
    verify_detached_release("resume-warm-crash").await;
}

#[cfg(unix)]
#[tokio::test]
async fn detached_session_stdout_eof_releases_cache() {
    verify_detached_release("resume-warm-eof").await;
}

async fn verify_detached_release(mode: &str) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", mode, true);
    db.call("task.put",json!({"id":"t","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"s","title":"订阅","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let lease = json!({"taskId":"t","leaseId":"v"});
    let read = json!({"taskId":"t"});
    let start = std::time::Instant::now();
    for method in ["task.retain", "session.config.read", "task.release"] {
        let params = if method.starts_with("task.") {
            lease.clone()
        } else {
            read.clone()
        };
        let reply = task_request(&mut peer, &db, root, "temporary", method, params).await;
        assert!(reply.get("result").is_some(), "{reply}");
    }
    if mode != "resume-warm" {
        let trigger = agents.join("methods.crash");
        std::fs::write(&trigger, []).unwrap();
        wait_for_cache_release(&mut peer, &db, 5).await;
        std::fs::remove_file(trigger).unwrap();
    } else {
        wait_for_cache_release(&mut peer, &db, 38).await;
        assert!(start.elapsed() >= Duration::from_secs(30));
    }
    task_request(&mut peer, &db, root, "temporary", "task.retain", lease).await;
    let reply = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        read,
    )
    .await;
    assert!(reply["result"].is_array());
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/resume")
            .count(),
        2
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn task_models_update_cache_without_overwriting_draft_defaults() {
    for fresh in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        register_peer(&agents, "acp-custom", "resume-first", true);
        let session = if fresh {
            Value::Null
        } else {
            json!("hidden-session")
        };
        db.call("task.put",json!({"id":"t","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":session,"title":"任务","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            json!({"taskId":"t","leaseId":"v"}),
        )
        .await;
        for (change, model, effort) in [
            (None, "a", "low"),
            (Some(("pick", "b")), "b", "low"),
            (Some(("effort", "high")), "b", "high"),
        ] {
            let (method, params) = match change {
                None => ("session.config.read", json!({"taskId":"t"})),
                Some((id, value)) => (
                    "session.config.write",
                    json!({"taskId":"t","configId":id,"value":value}),
                ),
            };
            let reply = task_request(&mut peer, &db, root, "temporary", method, params).await;
            assert_eq!(reply["result"][1]["currentValue"], model, "{reply}");
            let cache = wait_for_model(&mut peer, &db, model, effort).await;
            let n = usize::from(model == "b");
            assert_eq!(
                cache["modelOptions"][n],
                json!({"modelId":model,"configOptions":[reply["result"][0]]}),
                "{cache}"
            );
            assert_eq!(cache["modelOptions"].as_array().unwrap().len(), n + 1);
            if fresh {
                assert_eq!(
                    cache["values"],
                    json!({"pick":"a","effort":"low","flag":false})
                );
                assert_eq!(cache["configOptions"][1]["currentValue"], "a");
            } else {
                assert_eq!(cache["values"], json!({}));
                assert_eq!(cache["configOptions"], json!([]));
            }
        }
        peer.finish(true).await;
    }
}

async fn wait_for_model(peer: &mut Peer, db: &LocalCatalog, model: &str, effort: &str) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            let mut frame = peer
                .agents(db, "settings.cache.read", json!({"engine":"acp-custom"}))
                .await;
            let cache = frame["result"].take();
            if cache["modelOptions"]
                .as_array()
                .and_then(|m| m.last())
                .is_some_and(|m| {
                    m["modelId"] == model && m["configOptions"][0]["currentValue"] == effort
                })
            {
                return cache;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn idle_model_updates_use_launch_binding_and_recheck_after_claim() {
    for rotated in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        register_peer(&agents, "acp-custom", "resume-learn", true);
        db.call("task.put",json!({"id":"t","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"任务","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            json!({"taskId":"t","leaseId":"v"}),
        )
        .await;
        let response = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            json!({"taskId":"t"}),
        )
        .await;
        assert_eq!(response["result"][1]["currentValue"], "a");
        wait_for_model(&mut peer, &db, "a", "low").await;
        let path = base.join("config-cache/acp-custom.json");
        let original = std::fs::read(&path).unwrap();
        std::fs::write(agents.join("methods.announce"), []).unwrap();
        if rotated {
            // 在新公告等待跨进程锁时改动临时目录内的默认值，旧连接不能向新身份发布。
            let mut changed = false;
            loop {
                let frame = peer.read().await;
                if frame["event"]["type"] == "acp.session.updated" {
                    continue;
                }
                let config = frame["payload"]["key"] == "acp-config-cache:acp-custom";
                if config && frame["operation"] == "acp.storage.claim" {
                    let dir = base.join("settings");
                    std::fs::create_dir_all(&dir).unwrap();
                    std::fs::write(
                        dir.join("acp-custom.json"),
                        json!({"version":1,"configured":true,"values":{"flag":true}}).to_string(),
                    )
                    .unwrap();
                    changed = true;
                }
                let done = changed && config && frame["operation"] == "acp.storage.release";
                peer.send(db.acp_response(frame).await).await;
                if done {
                    break;
                }
            }
            assert_eq!(std::fs::read(path).unwrap(), original);
            let frame = peer
                .agents(&db, "settings.cache.read", json!({"engine":"acp-custom"}))
                .await;
            assert_eq!(frame.get("result"), Some(&Value::Null));
        } else {
            let frame = timeout(Duration::from_secs(3), peer.read_task_frame(&db))
                .await
                .expect("模型变化应主动广播");
            assert_eq!(frame["projectId"], "temporary");
            assert_eq!(frame["event"]["type"], "acp.session.updated");
            assert_eq!(frame["event"]["taskId"], "t");
            assert_eq!(
                frame["event"]["payload"]["state"]["configOptions"][1]["currentValue"],
                "b"
            );
            let page = wait_for_model(&mut peer, &db, "b", "high").await;
            assert_eq!(page["modelOptions"].as_array().unwrap().len(), 2);
            assert!(!page.to_string().contains("foreign"));
        }
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn native_revision_reopens_idle_session_and_rejects_change_before_prompt() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    let home = root.join("isolated");
    std::fs::create_dir(&home).unwrap();
    let mut record = register_peer(&agents, "codex", "resume", true);
    record["env"] = json!({"CODEX_HOME":home});
    std::fs::write(agents.join("codex.json"), record.to_string()).unwrap();
    db.call("task.put",json!({"id":"t","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"标题","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.retain",
        json!({"taskId":"t","leaseId":"v"}),
    )
    .await;
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
    for n in 1..=2 {
        if n == 2 {
            std::fs::write(home.join("config.toml"), "# external edit").unwrap();
        }
        let page = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            json!({"taskId":"t"}),
        )
        .await;
        assert!(page["result"].is_array(), "{page}");
        assert_eq!(log().matches("thread/resume").count(), n);
        assert_eq!(log().matches("thread/unsubscribe").count(), n - 1);
    }
    let mut request = start(root, 1, "temporary");
    request["method"] = json!("turn.start");
    request["params"] = json!({"taskId":"t","input":{"text":"不要发送","skills":[],"files":[],"images":[],"textAttachments":[]},"options":{"approvalPolicy":"on-request","approvalsReviewer":"user","model":"alpha","reasoningEffort":"","sandboxMode":"workspace-write"}});
    peer.send(request).await;
    let mut changed = false;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert!(frame["error"].is_string(), "{frame}");
            break;
        }
        if frame["operation"] == "task.patch" && frame["payload"]["status"] == "active" {
            changed = true;
            std::fs::write(home.join("config.toml"), "# changed again before sending").unwrap();
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert!(changed);
    assert!(!log().contains("turn/start"));
    let row = db.call("task.read", json!({"id":"t"})).await.unwrap();
    assert_eq!(row["status"], "idle");
    assert_eq!(row["sessionId"], "hidden-session");
    peer.finish(true).await;
}

#[tokio::test]
async fn codefree_pool_separates_process_identity_from_project_config() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = model_adapter(root);
    let engine = "acp-codefree-o";
    let path = agents.join("acp-codefree-o.json");
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    record["env"]
        .as_object_mut()
        .unwrap()
        .remove("OPENCODE_CONFIG_DIR");
    let package: Value = serde_json::from_str(include_str!(
        "../../../packages/codefree-o-acp/package.json"
    ))
    .unwrap();
    record["env"]["ADAPTER_VERSION"] = package["version"].clone();
    std::fs::write(path, record.to_string()).unwrap();
    for project in ["a", "b"] {
        let cwd = root.join(project);
        std::fs::create_dir(&cwd).unwrap();
        db.call(
            "project.register",
            json!({"id":project,"name":project,"path":cwd,"createdAt":"2026-12-21"}),
        )
        .await
        .unwrap();
    }
    let mut peer = Peer::new(root);
    let config = root.join("a/codefree.json");
    std::fs::write(&config, r#"{"model":"new/team/base"}"#).unwrap();
    let launches = || std::fs::read_to_string(agents.join("log.launch")).unwrap();
    for (id, project, model, count) in [
        ("first", "a", "new/team/base", 1),
        ("other", "b", "old/team/base", 1),
        ("schema", "a", "new/team/base", 1),
        ("changed", "a", "old/team/base", 2),
        ("unchanged", "b", "old/team/base", 2),
        ("account", "b", "old/team/base", 3),
        ("global", "b", "new/team/base", 4),
    ] {
        match id {
            "schema" => std::fs::write(
                &config,
                r#"{"$schema":"https://opencode.ai/config.json", "model":"new/team/base"}"#,
            )
            .unwrap(),
            "changed" => std::fs::write(&config, r#"{"model":"old/team/base"}"#).unwrap(),
            "account" => std::fs::write(
                root.join(".codefree-o/.local/share/codefree.json"),
                r#"{"userId":"changed"}"#,
            )
            .unwrap(),
            "global" => {
                let dir = root.join(".codefree-o/.config");
                std::fs::create_dir(&dir).unwrap();
                std::fs::write(dir.join("config.json"), r#"{"model":"new/team/base"}"#).unwrap();
            }
            _ => (),
        }
        let cwd = root.join(project);
        let session = (id == "schema").then_some(id);
        db.call("task.put",json!({"id":id,"provider":engine,"projectId":project,"cwd":cwd,"sessionId":session,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        task_request(
            &mut peer,
            &db,
            &cwd,
            project,
            "task.retain",
            json!({"taskId":id,"leaseId":"v"}),
        )
        .await;
        let frame = task_request(
            &mut peer,
            &db,
            &cwd,
            project,
            "session.config.read",
            json!({"taskId":id}),
        )
        .await;
        assert_eq!(frame["result"][0]["currentValue"], model, "{id} {frame}");
        assert_eq!(launches().lines().count(), count, "{id}");
        if id == "schema" {
            let preview = task_request(
                &mut peer,
                &db,
                &cwd,
                project,
                "settings.preview",
                json!({"engine":engine,"values":{"model":"new/other"}}),
            )
            .await;
            assert_eq!(
                preview["result"]["values"]["model"], "new/other",
                "{preview}"
            );
            assert_eq!(launches().lines().count(), 1);
        }
    }
    assert!(
        launches()
            .lines()
            .all(|p| !Path::new(p).starts_with(root.join("a"))
                && !Path::new(p).starts_with(root.join("b")))
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn codefree_task_routes_defaults_and_rechecks_project_model_on_resume() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = model_adapter(root);
    let config = root.join("local/opencode.jsonc");
    std::fs::write(&config, "{model:'new/team/base'}").unwrap();
    db.call("task.put",json!({"id":"t","provider":"acp-codefree-o","projectId":null,"cwd":root,"sessionId":null,"title":"模型","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.retain",
        json!({"taskId":"t","leaseId":"v"}),
    )
    .await;
    let read = json!({"taskId":"t"});
    let method = "session.config.read";
    let first = task_request(&mut peer, &db, root, "temporary", method, read.clone()).await;
    assert_eq!(
        first["result"][0]["currentValue"], "new/team/base",
        "{first}"
    );
    let written = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.write",
        json!({"taskId":"t","configId":"model","value":"new/other"}),
    )
    .await;
    assert_eq!(
        written["result"][0]["currentValue"], "new/other",
        "{written}"
    );
    for (native, expected) in [
        ("new/team/base", "new/other"),
        ("old/team/base", "old/team/base"),
    ] {
        std::fs::write(&config, format!("{{ model: '{native}', }} // {expected}")).unwrap();
        let page = task_request(&mut peer, &db, root, "temporary", method, read.clone()).await;
        assert_eq!(page["result"][0]["currentValue"], expected, "{page}");
    }
    let methods = std::fs::read_to_string(agents.join("log")).unwrap();
    assert_eq!(methods.matches("session/new").count(), 1);
    // 首次配置写入沿用创建连接。仅两次原生项目配置变更需要重新恢复。
    assert_eq!(methods.matches("session/resume").count(), 2);
    assert!(
        !root
            .join("宿主 data/config-cache/acp-codefree-o.json")
            .exists()
    );
    peer.finish(true).await;
}

async fn start_shared_prompts(root: &Path, db: &LocalCatalog) -> Peer {
    let agents = root.join("宿主 data/agents");
    let mut peer = Peer::new(root);
    let lease = |id: &str| json!({"taskId":id,"leaseId":"v"});
    for id in ["a", "b"] {
        db.call("task.put",json!({"id":id,"provider":"acp-custom","projectId":null,"cwd":root,"sessionId":id,"title":"并发","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        task_request(&mut peer, db, root, "temporary", "task.retain", lease(id)).await;
        let page = task_request(
            &mut peer,
            db,
            root,
            "temporary",
            "session.config.read",
            json!({"taskId":id}),
        )
        .await;
        assert!(page["result"].is_array(), "{page}");
    }
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log().matches("initialize").count(), 1);
    for (n, id) in [(1, "a"), (2, "b")] {
        let mut req = start(root, n, "temporary");
        req["method"] = json!("turn.start");
        req["params"] = json!({"taskId":id,"input":{"text":id,"skills":[],"files":[],"images":[],"textAttachments":[]},"options":{"approvalPolicy":"on-request","approvalsReviewer":"user","model":"a","reasoningEffort":"","sandboxMode":"workspace-write"}});
        peer.send(req).await;
    }
    peer
}

#[tokio::test]
async fn acknowledged_turns_leave_room_for_foreground_requests() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register_peer(
        &root.join("宿主 data/agents"),
        "acp-custom",
        "resume-multi",
        true,
    );
    let mut peer = start_shared_prompts(root, &db).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["event"]["type"] == "pending_request.created" {
            break;
        }
    }
    // 两个回合已确认，仍在等待 Agent 和审批。填满 31 个前台名额后还能交付最后一个请求。
    for id in 10..41 {
        peer.send(start(root, id, "p")).await;
        let frame = peer.read().await;
        assert_eq!(frame["operation"], "project.read", "{id} {frame}");
    }
    peer.send(json!({"id":41,"method":"agents.progress"})).await;
    assert_eq!(peer.read().await["result"], json!({"operations":[]}));
    peer.finish(true).await;
}

#[tokio::test]
async fn resumed_child_delivers_live_updates_without_a_new_prompt() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register_peer(
        &root.join("宿主 data/agents"),
        "acp-custom",
        "resume-multi-early",
        true,
    );
    db.call("task.put",json!({"id":"a","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"a","title":"测试","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "task.retain",
        json!({"taskId":"a","leaseId":"v"}),
    )
    .await;
    let mut req = start(root, 2, "temporary");
    req["method"] = json!("session.state.read");
    req["params"] = json!({"taskId":"a"});
    peer.send(req).await;
    let mut received = false;
    let mut restored = false;
    while !received || !restored {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
        } else if f["id"] == 2 {
            assert!(f["result"]["configOptions"].is_array(), "{f}");
            restored = true;
        } else if f["event"]["type"] == "message.delta" {
            assert_eq!(f["event"]["payload"]["delta"], "恢复后的实时消息");
            received = true;
        }
    }
    let page = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.unsubscribe",
        json!({"taskId":"a"}),
    )
    .await;
    assert_eq!(page["result"]["status"], "busy");
    // 本机还没有历史头的远端会话也要保留已交付的正文。断流后不能继续显示子会话正在运行。
    std::fs::write(root.join("宿主 data/agents/methods.crash"), []).unwrap();
    let mut disconnected = false;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
            continue;
        }
        let event = &frame["event"];
        assert_ne!(event["type"], "provider.error", "{event}");
        if event["payload"]["item"]["state"] == "unknown" {
            disconnected = true;
        }
        if event["type"] == "acp.background.updated" && event["payload"]["completedAt"].is_string()
        {
            break;
        }
    }
    assert!(disconnected);
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"a","localOnly":true}),
    )
    .await;
    let items = &page["result"]["turns"][0]["items"];
    assert_eq!(items[0]["state"], "unknown");
    assert_eq!(items[1]["text"], "恢复后的实时消息");
    peer.finish(true).await;
}

#[tokio::test]
async fn child_permission_survives_parent_cancel_and_parent_can_report_back() {
    verify_parent_report(false).await;
}

#[tokio::test]
#[ignore = "等待真实 30 秒后台静默期，验证父级回报能够落盘"]
async fn child_report_is_committed_after_quiet_period() {
    verify_parent_report(true).await;
}

async fn verify_parent_report(wait: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register_peer(
        &root.join("宿主 data/agents"),
        "acp-custom",
        "resume-multi-child",
        true,
    );
    let mut peer = start_shared_prompts(root, &db).await;
    let mut child = Value::Null;
    let mut text = String::new();
    let mut resolved = 0;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
            continue;
        }
        assert!(frame.get("error").is_none(), "{frame}");
        let e = &frame["event"];
        if e["taskId"] != "a" {
            continue;
        }
        let mut action = start(root, 3, "temporary");
        let (q, decision) = match e["type"].as_str() {
            Some("pending_request.created") => {
                let q = &e["payload"]["request"];
                if q["acpSubagent"]["sessionId"] == "child" {
                    child = q.clone();
                    action["method"] = json!("turn.interrupt");
                    action["params"] = json!({"taskId":"a","turnId":q["turnId"]});
                    peer.send(action).await;
                    continue;
                }
                assert_eq!(q["itemId"], "acp:tool:summary");
                (q, "deny")
            }
            Some("pending_request.expired") => panic!("意外过期 {e}"),
            Some("turn.completed") => {
                assert_eq!(e["payload"]["turn"]["status"], "interrupted");
                assert!(!child.is_null());
                (&child, "allow")
            }
            Some("pending_request.resolved") => {
                resolved += 1;
                continue;
            }
            Some("message.delta") => {
                text.push_str(e["payload"]["delta"].as_str().unwrap());
                if text.ends_with("已拒绝") {
                    break;
                }
                continue;
            }
            _ => continue,
        };
        action["id"] = json!(4 + resolved);
        action["method"] = json!("request.resolve");
        action["params"] = json!({"requestId":q["requestId"],"turnId":q["turnId"],"itemId":q["itemId"],"projectId":"temporary","taskId":"a","type":"tool_approval","resolution":{"decision":decision}});
        peer.send(action).await;
    }
    assert_eq!(resolved, 2);
    assert_eq!(text, "后台汇总已拒绝");
    if wait {
        loop {
            let frame = peer.read_with_timeout(38).await;
            if frame.get("catalogId").is_some() {
                peer.send(db.acp_response(frame).await).await;
            } else if frame["event"]["type"] == "acp.background.updated"
                && frame["event"]["payload"]["completedAt"].is_string()
            {
                break;
            }
        }
        let page = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":"a","localOnly":true}),
        )
        .await;
        assert!(
            page["result"]["turns"].to_string().contains("已拒绝"),
            "{page}"
        );
        let page = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.unsubscribe",
            json!({"taskId":"a"}),
        )
        .await;
        assert_eq!(page["result"]["status"], "unsubscribed");
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn shared_process_crash_expires_pending_and_recovers_both_tasks() {
    verify_shared_disconnect("resume-multi-crash").await;
}

#[cfg(unix)]
#[tokio::test]
async fn shared_process_stdout_eof_ends_pending_turns() {
    verify_shared_disconnect("resume-multi-eof").await;
}

async fn verify_shared_disconnect(mode: &str) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", mode, true);
    let mut peer = start_shared_prompts(root, &db).await;
    let trigger = agents.join("methods.crash");
    let count = if mode == "resume-multi-crash" { 64 } else { 1 };
    let mut pending = std::collections::VecDeque::new();
    let mut expired = 0;
    let mut saved = std::collections::HashMap::new();
    while saved.len() < 2 {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
            continue;
        }
        assert!(frame.get("error").is_none(), "{frame}");
        let event = &frame["event"];
        match event["type"].as_str() {
            Some("pending_request.created") => {
                pending.push_back(event["payload"]["request"].clone());
                assert_eq!(event["taskId"], "b");
                // 等宿主公开全部审批后再中断进程，确保两项任务在同一次断连中收尾。
                if pending.len() == count {
                    std::fs::write(&trigger, []).unwrap();
                }
            }
            Some("pending_request.expired") => {
                let mut expected = pending.pop_front().unwrap();
                expected["status"] = json!("expired");
                assert!(
                    event["payload"]["request"] == expected,
                    "第 {} 条审批过期通知不匹配",
                    expired + 1
                );
                expired += 1;
            }
            Some("turn.completed") => {
                let turn = &event["payload"]["turn"];
                assert_eq!(turn["status"], "failed");
                assert!(
                    matches!(
                        turn["error"].as_str(),
                        Some(
                            "Connection terminated"
                                | "Incoming transport closed"
                                | "与智能体的连接已中断"
                        )
                    ),
                    "断连时应说明原因: {}",
                    turn["error"]
                );
                let id = event["taskId"].as_str().unwrap();
                assert!(saved.insert(id.to_owned(), turn.clone()).is_none());
            }
            _ => (),
        }
    }
    assert_eq!(expired, count);
    assert!(pending.is_empty());
    std::fs::remove_file(trigger).unwrap();
    for (id, text) in [("a", "甲回复"), ("b", "乙回复")] {
        let row = db.call("task.read", json!({"id":id})).await.unwrap();
        assert_eq!(row["status"], "idle");
        assert_eq!(row["sessionId"], id);
        let page = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.read",
            json!({"taskId":id,"localOnly":true}),
        )
        .await;
        assert_eq!(page["result"]["turns"], json!([saved[id]]));
        assert_eq!(saved[id]["items"][1]["text"], text);
        let read = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            json!({"taskId":id}),
        )
        .await;
        assert!(read["result"].is_array(), "{id} {read}");
    }
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("initialize").count(), 2);
    if mode == "resume-multi-eof" {
        assert!(log.contains("eof-exit\ninitialize\n"), "{log}");
    }
    for id in ["a", "b"] {
        assert_eq!(log.matches(&format!("session/prompt {id}")).count(), 1);
        assert_eq!(log.matches(&format!("session/resume {id}")).count(), 2);
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn shared_process_routes_concurrent_prompts_permissions_and_cancellation() {
    for stall in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        register_peer(
            &agents,
            "acp-custom",
            if stall {
                "resume-multi-stall"
            } else {
                "resume-multi"
            },
            true,
        );
        let mut peer = start_shared_prompts(root, &db).await;
        let lease = |id: &str| json!({"taskId":id,"leaseId":"v"});
        let log = || std::fs::read_to_string(agents.join("methods")).unwrap();
        let mut a = Value::Null;
        let mut pending = Value::Null;
        let mut texts = [String::new(), String::new()];
        let mut interrupted = false;
        loop {
            let frame = peer.read_with_timeout(9).await;
            if frame.get("catalogId").is_some() {
                peer.send(db.acp_response(frame).await).await;
                continue;
            }
            assert!(frame.get("error").is_none(), "{frame}");
            let event = &frame["event"];
            let id = &event["taskId"];
            match event["type"].as_str() {
                Some("turn.started") if id == "a" => a = event["turnId"].clone(),
                Some("message.delta") => texts[usize::from(id == "b")]
                    .push_str(event["payload"]["delta"].as_str().unwrap()),
                Some("pending_request.created") => {
                    assert_eq!(id, "b");
                    pending = event["payload"]["request"].clone();
                    assert_eq!(pending["itemId"], "acp:tool:confirm");
                    let mut stop = start(root, 3, "temporary");
                    stop["method"] = json!("turn.interrupt");
                    stop["params"] = json!({"taskId":"a","turnId":a});
                    peer.send(stop).await;
                }
                Some("turn.completed") if id == "a" => {
                    assert_eq!(event["payload"]["turn"]["status"], "interrupted");
                    interrupted = true;
                    if stall {
                        // 取消未收敛时，不能另起进程并发恢复同一原生会话。
                        let reply = task_request(
                            &mut peer,
                            &db,
                            root,
                            "temporary",
                            "session.config.read",
                            json!({"taskId":"a"}),
                        )
                        .await;
                        assert!(reply["error"].is_string(), "{reply} {}", log());
                    }
                    let mut answer = start(root, 4, "temporary");
                    answer["method"] = json!("request.resolve");
                    answer["params"] = json!({"requestId":pending["requestId"],"turnId":pending["turnId"],"itemId":pending["itemId"],"projectId":"temporary","taskId":"b","type":"tool_approval","resolution":{"decision":"allow"}});
                    peer.send(answer).await;
                }
                Some("turn.completed") => {
                    assert_eq!(id, "b");
                    assert_eq!(event["payload"]["turn"]["status"], "completed");
                    assert!(!event.to_string().contains("错误归属"));
                    break;
                }
                _ => (),
            }
        }
        assert!(interrupted);
        assert_eq!(texts, ["甲回复", "乙回复乙完成"]);
        if stall {
            // 即使窗口仍保留订阅，健康回合结束后也要自动回收已隔离的进程。
            wait_for_cache_release(&mut peer, &db, 5).await;
            assert!(log().contains("session/close b"));
            let read = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.config.read",
                json!({"taskId":"a"}),
            )
            .await;
            assert!(read["result"].is_array(), "{read}");
            assert_eq!(log().matches("initialize").count(), 2);
        }
        for id in ["a", "b"] {
            let reply =
                task_request(&mut peer, &db, root, "temporary", "task.release", lease(id)).await;
            assert_eq!(reply.get("result"), Some(&Value::Null), "{reply}");
            assert!(log().contains(&format!("session/close {id}")));
        }
        assert_eq!(log().matches("session/cancel").count(), 1);
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn process_reuse_is_scoped_to_project_and_config_revision() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-cap", true);
    db.call(
        "project.register",
        json!({"id":"p","name":"项目","path":root,"createdAt":"2026-12-21"}),
    )
    .await
    .unwrap();
    let mut peer = Peer::new(root);
    for (id, project, expected) in [
        ("one", "temporary", 1),
        ("two", "p", 2),
        ("three", "p", 2),
        ("four", "p", 3),
    ] {
        if id == "four" {
            let dir = base.join("settings");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(
                dir.join("acp-custom.json"),
                json!({"version":1,"configured":true,"values":{"flag":true}}).to_string(),
            )
            .unwrap();
        }
        db.call("task.put",json!({"id":id,"provider":"acp-custom","projectId":(project!="temporary").then_some(project),"cwd":root,"sessionId":id,"title":"隔离","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        task_request(
            &mut peer,
            &db,
            root,
            project,
            "task.retain",
            json!({"taskId":id,"leaseId":"v"}),
        )
        .await;
        let result = task_request(
            &mut peer,
            &db,
            root,
            project,
            "session.state.read",
            json!({"taskId":id}),
        )
        .await;
        assert!(result["result"]["configOptions"].is_array(), "{result}");
        assert_eq!(
            std::fs::read_to_string(agents.join("methods"))
                .unwrap()
                .matches("initialize")
                .count(),
            expected,
            "{id}"
        );
    }
    let result = task_request(
        &mut peer,
        &db,
        root,
        "p",
        "project.release",
        json!({"projectId":"p"}),
    )
    .await;
    assert_eq!(result["result"], "p");
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/close")
            .count(),
        3
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn workspace_pool_shares_new_sessions_only_in_the_same_project() {
    for (engine, mode) in [
        ("acp-codefree-o", "resume-pool-codefree"),
        #[cfg(unix)]
        ("acp-antigravity-acp", "resume-pool-agy"),
        #[cfg(unix)]
        ("acp-antigravity-acp", "resume-pool-agy-workers"),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        // 自定义入口只应获得工作区内的复用，即使握手声明了受支持的版本。
        if mode == "resume-pool-codefree" {
            register_peer(&agents, engine, mode, true);
        } else {
            register_agent_pool(root, engine, mode);
        }
        if engine == "acp-codefree-o" {
            let account = root.join(".codefree-o/.local/share");
            std::fs::create_dir_all(&account).unwrap();
            std::fs::write(account.join("codefree.json"), "{}").unwrap();
        }
        std::fs::write(root.join("marker"), "workspace").unwrap();
        db.call(
            "project.register",
            json!({"id":"p","name":"项目","path":root,"createdAt":"2026-12-21"}),
        )
        .await
        .unwrap();
        let mut peer = Peer::new(root);
        // 同项目恢复必须核对授权目录。即使 cwd 相同，临时会话也不能加入另一项目的连接。
        let external = tempfile::tempdir().unwrap();
        let other = external.path();
        std::fs::write(other.join("marker"), "other").unwrap();
        for (id, project, cwd, session, count) in [
            ("one", "p", root, None, 1),
            ("two", "p", root, None, 1),
            ("resume", "p", root, Some("saved"), 1),
            ("extra", "p", root, Some("restricted"), 2),
            ("three", "temporary", root, None, 3),
            ("other", "temporary", other, None, 4),
        ] {
            if id == "extra" {
                use sha2::{Digest, Sha256};
                let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(id));
                let dir = root.join("宿主 data/session-initialization");
                let folder =
                    codexly_service::local_catalog::project_path(&other.canonicalize().unwrap());
                let journal = json!({
                    "version":1, "phase":"done", "taskId":id, "provider":engine, "projectId":project,
                    "sessionId":session, "cwd":cwd, "additionalDirectories":[folder]
                });
                std::fs::write(dir.join(format!("{key}.json")), journal.to_string()).unwrap();
            }
            db.call("task.put",json!({"id":id,"provider":engine,"projectId":(project=="p").then_some(project),"cwd":cwd,"sessionId":session,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
            task_request(
                &mut peer,
                &db,
                cwd,
                project,
                "task.retain",
                json!({"taskId":id,"leaseId":"v"}),
            )
            .await;
            let frame = task_request(
                &mut peer,
                &db,
                cwd,
                project,
                "session.state.read",
                json!({"taskId":id}),
            )
            .await;
            assert_eq!(
                frame["result"]["availableCommands"][0]["name"],
                if cwd == other { "other" } else { "workspace" },
                "{engine} {frame}"
            );
            let log = std::fs::read_to_string(agents.join("methods")).unwrap();
            assert_eq!(
                log.matches("initialize").count(),
                count,
                "{mode} {id} {log}"
            );
        }
        peer.finish(true).await;
    }
}

fn register_agent_pool(root: &Path, engine: &str, mode: &str) {
    let agents = root.join("宿主 data/agents");
    std::fs::write(root.join("marker"), "temporary").unwrap();
    if engine == "codex" {
        register_peer(&agents, engine, mode, true);
        return;
    }
    #[cfg(unix)]
    if engine == "acp-antigravity-acp" {
        return register_agy_peer(&agents, mode);
    }
    let mut record = register_peer(&agents, engine, mode, true);
    let entry = root.join("fixture/dist/index.js");
    std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
    std::fs::write(entry.with_file_name("package.json"), r#"{"type":"module"}"#).unwrap();
    std::fs::copy(record["args"][0].as_str().unwrap(), &entry).unwrap();
    record["args"] = json!([entry]);
    record["env"] = json!({"TEST_MODE":mode,"TEST_LOG":agents.join("methods")});
    std::fs::write(agents.join(format!("{engine}.json")), record.to_string()).unwrap();
}

#[tokio::test]
async fn codex_pool_cancelling_first_creation_during_handshake_keeps_waiting_task() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_agent_pool(root, "codex", "resume-pool-hold");
    let mut peer = Peer::new(root);
    let log = || std::fs::read_to_string(agents.join("methods")).unwrap_or_default();
    for id in [1, 2] {
        let task = format!("new-{id}");
        db.call("task.put",json!({"id":task,"provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut req = start(root, id, "temporary");
        req["method"] = json!("session.state.read");
        req["params"] = json!({"taskId":task});
        peer.send(req).await;
        // 先让首项启动，再驱动第二项完成目录和租约请求，握手始终由文件闸门控制。
        timeout(Duration::from_secs(8), async {
            loop {
                tokio::select! {
                    _ = peer.output.fill_buf() => {
                        let frame = peer.read().await;
                        assert!(frame["catalogId"].is_number(), "{frame}");
                        peer.send(db.acp_response(frame).await).await;
                    }
                    _ = tokio::time::sleep(Duration::from_millis(150)) => {
                        if log().contains("initialize") {break;}
                    }
                }
            }
        })
        .await
        .unwrap();
    }
    peer.send(json!({"cancelId":1})).await;
    std::fs::write(agents.join("methods.release"), []).unwrap();
    let mut done = [false; 2];
    while done != [true; 2] {
        let frame = peer.read().await;
        if frame["catalogId"].is_number() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["id"] == 1 {
            assert!(frame["error"].is_string(), "{frame}");
            done[0] = true;
        } else {
            assert_eq!(frame["id"], 2, "{frame}");
            assert_eq!(
                frame["result"]["availableCommands"]
                    .as_array()
                    .unwrap()
                    .last()
                    .unwrap()["name"],
                "$temporary",
                "{frame}"
            );
            done[1] = true;
        }
    }
    assert!(db.call("task.read", json!({"id":"new-1"})).await.unwrap()["sessionId"].is_null());
    assert_eq!(log().matches("thread/start").count(), 1);
    assert_eq!(log().matches("initialize").count(), 1);
    peer.finish(true).await;
}

#[tokio::test]
async fn process_pool_requires_verified_version_and_close_and_rejects_duplicate_ids() {
    for (engine, mode) in [
        ("acp-custom", "resume-pool-old"),
        ("acp-custom", "resume-pool-no-close"),
        ("codex", "resume-pool-duplicate"),
        #[cfg(unix)]
        ("acp-antigravity-acp", "resume-pool-agy-old"),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        register_agent_pool(root, engine, mode);
        let mut peer = Peer::new(root);
        let duplicate = mode == "resume-pool-duplicate";
        for (task, session) in [("first", Some("active")), ("second", None)] {
            db.call("task.put",json!({"id":task,"provider":engine,"projectId":null,"cwd":root,"sessionId":session,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
            task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "task.retain",
                json!({"taskId":task,"leaseId":"v"}),
            )
            .await;
            let frame = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "session.state.read",
                json!({"taskId":task}),
            )
            .await;
            if duplicate && task == "second" {
                assert!(frame["error"].is_string(), "{frame}");
                assert!(
                    db.call("task.read", json!({"id":task})).await.unwrap()["sessionId"].is_null()
                );
            } else {
                assert_eq!(
                    frame["result"]["availableCommands"]
                        .as_array()
                        .unwrap()
                        .last()
                        .unwrap()["name"],
                    if duplicate { "$temporary" } else { "temporary" },
                    "{frame}"
                );
            }
        }
        let log = std::fs::read_to_string(root.join("宿主 data/agents/methods")).unwrap();
        assert_eq!(
            log.matches("initialize").count(),
            if duplicate { 1 } else { 2 },
            "{mode} {log}"
        );
        assert!(!log.contains("session/close"), "{mode} {log}");
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn codex_new_tasks_follow_the_global_provider_before_and_after_a_legacy_resume() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register_agent_pool(root, "codex", "resume-pool-provider");
    let agents = root.join("宿主 data/agents");
    let home = root.join(".codex");
    std::fs::create_dir_all(&home).unwrap();
    let original = r#"model_provider = "Codexly"
[model_providers.OpenAI]
name = "OpenAI"
base_url = "https://other.example/v1"
requires_openai_auth = true
[model_providers.Codexly]
name = "Codexly"
base_url = "https://current.example/v1"
experimental_bearer_token = "current-secret"
"#;
    std::fs::write(home.join("config.toml"), original).unwrap();
    let mut peer = Peer::new(root);
    for (task, session, expected) in [
        ("first", None, "Codexly"),
        ("previous", Some("old"), "OpenAI"),
        ("next", None, "Codexly"),
    ] {
        db.call("task.put", json!({"id":task,"provider":"codex","projectId":null,"cwd":root,"sessionId":session,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            json!({"taskId":task,"leaseId":"v"}),
        )
        .await;
        let frame = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.state.read",
            json!({"taskId":task}),
        )
        .await;
        assert_eq!(
            frame["result"]["availableCommands"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["name"],
            "$temporary",
            "{task} {frame}"
        );
        let ids = std::fs::read_to_string(agents.join("methods.ids")).unwrap();
        assert_eq!(ids.lines().last(), Some(expected), "{task}");
    }
    // 旧会话的兼容进程可能用临时 CODEX_HOME 登记派生会话。即使宿主直接收到 EOF，
    // 也必须在删除临时目录前将索引指回真实的会话文件。
    let homes = std::fs::read_to_string(agents.join("methods.homes")).unwrap();
    let isolated = Path::new(homes.lines().next().unwrap());
    let id = uuid::Uuid::new_v4().to_string();
    let relative = format!("sessions/2026/12/28/rollout-2026-12-28T12-01-02-{id}.jsonl");
    let path = isolated.join(&relative);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(
        &path,
        json!({"type":"session_meta","payload":{"id":id}}).to_string(),
    )
    .unwrap();
    let index = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
    index
        .execute(
            "CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)",
            [],
        )
        .unwrap();
    index
        .execute(
            "INSERT INTO threads VALUES (?1,?2)",
            [id.as_str(), path.to_str().unwrap()],
        )
        .unwrap();
    peer.finish(true).await;
    let stable: String = index
        .query_row("SELECT rollout_path FROM threads WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(Path::new(&stable), home.join(relative));
    assert!(Path::new(&stable).is_file() && !isolated.exists());
    assert_eq!(
        std::fs::read_to_string(agents.join("methods.launch"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    assert_eq!(
        std::fs::read_to_string(home.join("config.toml")).unwrap(),
        original
    );
}

#[tokio::test]
async fn codex_pool_shares_cold_resumes_and_new_sessions_across_projects() {
    let (engine, mode) = ("codex", "resume-pool");
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_agent_pool(root, engine, mode);
    let mut peer = Peer::new(root);
    let mut requests = Vec::new();
    for (n, project) in [(1, "a"), (2, "b")] {
        let cwd = root.join(project);
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::write(cwd.join("marker"), project).unwrap();
        db.call(
            "project.register",
            json!({"id":project,"name":project,"path":cwd,"createdAt":"2026-12-21"}),
        )
        .await
        .unwrap();
        for (offset, session) in [(0, Some(project)), (2, None)] {
            let id = format!("{project}-{offset}");
            db.call("task.put",json!({"id":id,"provider":engine,"projectId":project,"cwd":cwd,"sessionId":session,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
            task_request(
                &mut peer,
                &db,
                &cwd,
                project,
                "task.retain",
                json!({"taskId":id,"leaseId":"v"}),
            )
            .await;
            let mut req = start(&cwd, n + offset, project);
            req["method"] = json!("session.state.read");
            req["params"] = json!({"taskId":id});
            requests.push(req);
        }
    }
    for req in &requests {
        peer.send(req.clone()).await;
    }
    while !requests.is_empty() {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
            continue;
        }
        let index = requests
            .iter()
            .position(|r| r["id"] == frame["id"])
            .unwrap();
        let req = requests.remove(index);
        assert_eq!(
            frame["result"]["availableCommands"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["name"],
            format!("${}", req["scope"]["id"].as_str().unwrap()),
            "{frame}"
        );
    }
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("initialize").count(), 1, "{log}");
    assert_eq!(log.matches("thread/start").count(), 2, "{log}");
    assert_eq!(log.matches("thread/resume").count(), 2, "{log}");
    let launch = std::fs::read_to_string(agents.join("methods.launch")).unwrap();
    for project in ["a", "b"] {
        assert_ne!(Path::new(launch.trim()), root.join(project));
    }
    let a = db.call("task.read", json!({"id":"a-2"})).await.unwrap();
    let b = db.call("task.read", json!({"id":"b-2"})).await.unwrap();
    assert_ne!(a["sessionId"], b["sessionId"]);
    let preview = task_request(
        &mut peer,
        &db,
        &root.join("a"),
        "a",
        "settings.preview",
        json!({"engine":engine,"values":{}}),
    )
    .await;
    assert_eq!(preview["result"]["values"]["model"], "alpha", "{preview}");
    let cache = peer
        .agents(&db, "settings.cache.refresh", json!({"engine":engine}))
        .await;
    assert_eq!(
        cache["result"]["availableCommands"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["name"],
        "$cache",
        "{cache}"
    );
    // 临时预览的早到公告不能占满待绑定队列，后续聊天仍须收到自己的命令列表。
    let previews = codexly_service::acp_transport::MAX_REQUESTS;
    for _ in 0..previews {
        let page = task_request(
            &mut peer,
            &db,
            &root.join("a"),
            "a",
            "settings.preview",
            json!({"engine":engine,"values":{},"includeCommands":true}),
        )
        .await;
        assert_eq!(
            page["result"]["availableCommands"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["name"],
            "$a",
            "{page}"
        );
    }
    for project in ["a", "b"] {
        let cwd = root.join(project);
        let state = task_request(
            &mut peer,
            &db,
            &cwd,
            project,
            "session.state.read",
            json!({"taskId":format!("{project}-2")}),
        )
        .await;
        assert_eq!(
            state["result"]["availableCommands"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["name"],
            format!("${}", project)
        );
        let released = task_request(
            &mut peer,
            &db,
            &cwd,
            project,
            "project.release",
            json!({"projectId":project}),
        )
        .await;
        assert_eq!(released["result"], project);
    }
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("thread/unsubscribe").count(), 4, "{log}");
    assert_eq!(log.matches("thread/start").count(), 2, "{log}");
    assert_eq!(log.matches("initialize").count(), 1, "{log}");
    // 两个项目全部释放后，另一个新任务仍可使用已关闭所有原生会话的暖进程。
    let cwd = root.join("a");
    db.call("task.put",json!({"id":"next","provider":engine,"projectId":"a","cwd":cwd,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let state = task_request(
        &mut peer,
        &db,
        &cwd,
        "a",
        "session.state.read",
        json!({"taskId":"next"}),
    )
    .await;
    assert_eq!(
        state["result"]["availableCommands"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["name"],
        "$a",
        "{state}"
    );
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("initialize").count(), 1, "{log}");
    // 即使登记文件和摘要没变，显式登出也必须撤销已经没有会话的暖进程。
    task_request(
        &mut peer,
        &db,
        &cwd,
        "a",
        "project.release",
        json!({"projectId":"a"}),
    )
    .await;
    let logout = peer
        .agents(&db, "agent.logout", json!({"engine":engine}))
        .await;
    assert_eq!(logout["result"], json!({}), "{logout}");
    let preview = task_request(
        &mut peer,
        &db,
        &cwd,
        "a",
        "settings.preview",
        json!({"engine":engine,"values":{}}),
    )
    .await;
    assert_eq!(preview["result"]["values"]["model"], "alpha", "{preview}");
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert!(
        log.contains("account/logout\ninitialize\nconfig/read\n"),
        "{log}"
    );
    peer.finish(true).await;
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "需要 CODEXLY_TEST_CODEX 指向本机已安装的 Codex CLI 可执行文件"]
async fn local_codex_process_reuse_and_release() {
    use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
    let entry = std::fs::canonicalize(std::env::var_os("CODEXLY_TEST_CODEX").unwrap()).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let data = root.join("宿主 data");
    let agents = data.join("agents");
    std::fs::create_dir_all(&agents).unwrap();
    use std::os::unix::fs::PermissionsExt;
    // exec 后 PID 不变，直接对真实 CLI 检查跨项目复用和空闲回收。隔离 HOME，不继承用户凭据。
    let hook = agents.join("codex");
    let log = agents.join("pids");
    std::fs::write(
        &hook,
        "#!/bin/sh\necho $$ >> \"$TEST_LOG\"\nexec \"$TEST_CODEX\" \"$@\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
    let record = json!({"engine":"codex","enabled":true,"name":"Codex","command":hook,"args":[],
        "env":{"TEST_CODEX":entry,"TEST_LOG":log}});
    std::fs::write(agents.join("codex.json"), record.to_string()).unwrap();
    let home = root.join(".codex");
    std::fs::create_dir(&home).unwrap();
    std::fs::write(
        home.join("auth.json"),
        r#"{"auth_mode":"apikey","OPENAI_API_KEY":"offline-test-only"}"#,
    )
    .unwrap();
    let start_peer = || {
        let mut command = Command::new(HOST);
        command
            .env_clear()
            .current_dir(root)
            .env("HTTPS_PROXY", "http://127.0.0.1:1")
            .env("TMPDIR", root)
            .env("CODEXLY_HOME", root);
        Peer::spawn(command, root, "", &data)
    };
    let request = async |peer: &mut Peer, id: &str, method: &str| {
        let mut frame = start(&root.join(id), 1, id);
        frame["method"] = json!(method);
        frame["params"] = match method {
            "session.state.read" => json!({"taskId":id}),
            "project.release" => json!({"projectId":id}),
            _ => json!({"taskId":id,"leaseId":"v"}),
        };
        peer.send(frame).await;
        loop {
            let reply = peer.read_with_timeout(45).await;
            if reply.get("catalogId").is_some() {
                peer.send(db.acp_response(reply).await).await;
            } else if reply.get("id").is_some() {
                assert!(reply.get("result").is_some(), "{id} {method} {reply}");
                if method == "project.release" {
                    assert_eq!(reply["result"], id);
                } else if method == "session.state.read" {
                    assert!(
                        reply["result"]["configOptions"]
                            .as_array()
                            .is_some_and(|a| !a.is_empty())
                    );
                }
                break;
            }
        }
    };
    let mut peer = start_peer();
    let mut sessions = Vec::new();
    for id in ["a", "b"] {
        let cwd = root.join(id);
        std::fs::create_dir(&cwd).unwrap();
        db.call(
            "project.register",
            json!({"id":id,"name":id,"path":cwd,"createdAt":"2026-12-21"}),
        )
        .await
        .unwrap();
        db.call("task.put",json!({"id":id,"provider":"codex","projectId":id,"cwd":cwd,"sessionId":null,"title":"本地验证","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        request(&mut peer, id, "session.state.read").await;
        let row = db.call("task.read", json!({"id":id})).await.unwrap();
        sessions.push(row["sessionId"].as_str().unwrap().to_owned());
    }
    assert_ne!(sessions[0], sessions[1]);
    peer.finish(true).await;
    // Codex 首次发送前不会持久化空会话。补入隔离的旧版历史样本，不向模型发送消息。
    let dir = home.join("sessions/2026/12/14");
    std::fs::create_dir_all(&dir).unwrap();
    for (project, id) in ["a", "b"].into_iter().zip(&sessions) {
        let time = "2026-12-14T14:36:11.000Z";
        let meta = json!({"timestamp":time,"type":"session_meta","payload":{"id":id,"timestamp":time,"cwd":root.join(project),"originator":"codex_cli_rs","cli_version":"0.1.0","source":"cli","model_provider":"openai"}});
        let message = json!({"timestamp":time,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"历史样本"}]}});
        std::fs::write(
            dir.join(format!("rollout-2026-12-14T14-36-11-{id}.jsonl")),
            format!("{meta}\n{message}\n"),
        )
        .unwrap();
    }
    // 重启后必须恢复原绑定，不能用重建空会话掩盖恢复失败。
    let mut peer = start_peer();
    for (id, session) in ["a", "b"].into_iter().zip(&sessions) {
        request(&mut peer, id, "task.retain").await;
        request(&mut peer, id, "session.state.read").await;
        assert_eq!(
            db.call("task.read", json!({"id":id})).await.unwrap()["sessionId"],
            session.as_str()
        );
    }
    let starts = std::fs::read_to_string(&log).unwrap();
    // 重启前新建两次、重启后恢复两次，每代宿主各启动一个 App Server。
    assert_eq!(starts.lines().count(), 2);
    let pid = Pid::from_raw(starts.lines().last().unwrap().parse().unwrap());
    request(&mut peer, "a", "task.release").await;
    assert!(kill(pid, None).is_ok());
    request(&mut peer, "b", "session.state.read").await;
    request(&mut peer, "b", "task.release").await;
    request(&mut peer, "a", "task.retain").await;
    request(&mut peer, "a", "session.state.read").await;
    assert_eq!(std::fs::read_to_string(&log).unwrap(), starts);
    // 先释放 a，保留 b 所在的原进程。已关闭的 ID 需要在另一个进程立即恢复，不能误报外部占用。
    request(&mut peer, "a", "project.release").await;
    request(&mut peer, "a", "task.retain").await;
    request(&mut peer, "a", "session.state.read").await;
    assert_eq!(
        db.call("task.read", json!({"id":"a"})).await.unwrap()["sessionId"],
        sessions[0]
    );
    assert!(kill(pid, None).is_ok());
    assert_eq!(std::fs::read_to_string(log).unwrap().lines().count(), 3);
    request(&mut peer, "a", "project.release").await;
    request(&mut peer, "b", "project.release").await;
    // 释放全部项目会先关闭原生会话。宿主继续运行，空闲 App Server 到期后应自行退出。
    assert!(kill(pid, None).is_ok());
    timeout(Duration::from_secs(40), async {
        while kill(pid, None) != Err(Errno::ESRCH) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    peer.finish(true).await;
}

#[tokio::test]
async fn live_answer_survives_restart_with_media_and_continuations() {
    verify_live_answer(false).await;
}

#[tokio::test]
#[ignore = "真实管道需要暂停读取超过原来的 45 秒写入时限"]
async fn paused_reader_keeps_the_accepted_turn_and_its_history() {
    verify_live_answer(true).await;
}

async fn verify_live_answer(mut pause_reader: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register_peer(
        &root.join("宿主 data/agents"),
        "acp-custom",
        "resume-answer",
        true,
    );
    db.call("task.put",json!({"id":"answer","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"回复","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let mut live_media = false;
    for text in ["large", "media"] {
        let mut request = start(root, 2, "temporary");
        request["method"] = json!("prompt.start");
        request["params"] = json!({"taskId":"answer","input":{"text":text,"images":[],"files":[],"skills":[],"textAttachments":[]}});
        peer.send(request).await;
        loop {
            let f = peer.read().await;
            if pause_reader && f["event"]["type"] == "turn.started" {
                // 已确认执行后让长回复填满管道，恢复时仍应收到原回合的完整正文和终态。
                tokio::time::sleep(Duration::from_secs(48)).await;
                assert_eq!(peer.child.try_wait().unwrap(), None, "暂停读取导致宿主退出");
                pause_reader = false;
            }
            if f.get("catalogId").is_some() {
                peer.send(db.acp_response(f).await).await;
                continue;
            }
            assert!(f.get("error").is_none() && f["event"]["type"] != "provider.error");
            if text == "media" {
                assert!(!f.to_string().contains("R0lGODlh"));
                if f["event"]["type"] == "item.started"
                    && f["event"]["payload"]["item"]["attachments"]
                        .as_array()
                        .is_some_and(|files| files.len() == 3)
                {
                    live_media = true;
                }
            }
            if f["event"]["type"] == "turn.completed" {
                assert_eq!(
                    f["event"]["payload"]["turn"]["status"], "completed",
                    "{text}"
                );
                break;
            }
        }
    }
    assert!(!pause_reader);
    assert!(live_media);
    peer.finish(true).await;
    let methods = std::fs::read_to_string(root.join("宿主 data/agents/methods")).unwrap();
    assert_eq!(
        methods.lines().filter(|m| *m == "session/prompt").count(),
        2
    );
    let mut peer = Peer::new(root);
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"answer","localOnly":true}),
    )
    .await;
    let turns = page["result"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    for (i, turn) in turns.iter().enumerate() {
        let answer = &turn["items"][1];
        let mut parts = Vec::new();
        for file in answer["attachments"].as_array().unwrap() {
            let export = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "attachment.export",
                json!({"taskId":"answer","attachmentId":file["id"]}),
            )
            .await;
            parts
                .push(std::fs::read_to_string(export["result"]["path"].as_str().unwrap()).unwrap());
        }
        if i == 0 {
            let body = answer["text"].as_str().unwrap().to_owned() + &parts.concat();
            assert!(body == format!("before{}after", "回答😀\n".repeat(240000)));
        } else {
            assert_eq!(parts, ["GIF89a", "abc", "xyz"]);
            assert_eq!(answer["text"], "beforeafter");
        }
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn prompt_after_host_exit_repairs_pending_history_without_resending() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "codex", "resume-save", true);
    db.call("task.put",json!({"id":"retry","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let prompt = |text: &str| json!({"taskId":"retry","input":{"text":text,"images":[],"files":[],"skills":[],"textAttachments":[]}});
    let mut peer = Peer::new(root);
    let mut request = start(root, 1, "temporary");
    request["method"] = json!("prompt.start");
    request["params"] = prompt("first");
    peer.send(request).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["event"]["type"] == "message.delta" {
            break;
        }
    }
    // 在原生回复已开始但历史还未落盘时断开宿主。应用只恢复目录状态，原窗口不再读首屏。
    peer.finish(true).await;
    db.call("task.patch", json!({"id":"retry","status":"idle"}))
        .await
        .unwrap();
    let mut peer = Peer::new(root);
    register_peer(&agents, "codex", "resume-busy-load", true);
    let blocked = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "prompt.start",
        prompt("第一条"),
    )
    .await;
    assert_eq!(blocked["error"], "ACP_HOST_PROMPT_NOT_SUBMITTED");
    register_peer(&agents, "codex", "resume-evicted", true);
    let reply = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "prompt.start",
        prompt("第一条"),
    )
    .await;
    assert_eq!(
        reply["event"]["type"], "acp.write_access.updated",
        "{reply}"
    );
    assert_eq!(reply["event"]["payload"]["historyChanged"], true);
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else if frame["event"]["type"] == "turn.completed" {
            assert_eq!(frame["event"]["payload"]["turn"]["status"], "completed");
            break;
        }
    }
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"retry","localOnly":true}),
    )
    .await;
    let turns = page["result"]["turns"].as_array().unwrap();
    assert_eq!(turns[0]["items"][0]["text"], "重复问题");
    assert_eq!(turns.last().unwrap()["items"][0]["text"], "第一条");
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("turn/start").count(), 2, "{log}");
    assert!(!log.contains("thread/start"));
    peer.finish(true).await;
}

#[tokio::test]
async fn codex_failed_prompt_allows_followups_without_repeating_or_losing_the_failed_turn() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "codex", "resume-save", true);
    db.call("task.put",json!({"id":"retry","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"已有","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let mut saved = Vec::new();
    for (text, status) in [
        ("限流", "failed"),
        ("继续", "completed"),
        ("下一步", "completed"),
    ] {
        if text == "下一步" {
            peer.finish(true).await;
            peer = Peer::new(root);
        }
        let mut request = start(root, 1, "temporary");
        request["method"] = json!("prompt.start");
        request["params"] = json!({"taskId":"retry","input":{"text":text,"images":[],"files":[],"skills":[],"textAttachments":[]}});
        peer.send(request).await;
        loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_some() {
                peer.send(db.acp_response(frame).await).await;
                continue;
            }
            assert!(frame.get("error").is_none(), "{text}: {frame}");
            if frame["event"]["type"] == "turn.completed" {
                let turn = &frame["event"]["payload"]["turn"];
                assert_eq!(turn["status"], status);
                assert_eq!(turn["items"][1]["text"], text);
                if text == "限流" {
                    assert_eq!(turn["error"], "429 Too Many Requests");
                }
                saved.push(turn.clone());
                break;
            }
        }
    }
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"retry","localOnly":true}),
    )
    .await;
    assert_eq!(page["result"]["turns"], json!(saved));
    peer.finish(true).await;
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("turn/start").count(), 3);
    assert!(!log.contains("thread/start"));
}

#[tokio::test]
async fn failed_append_is_visible_and_recovers_before_next_prompt() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let base = root.join("宿主 data");
    let agents = base.join("agents");
    register_peer(&agents, "acp-custom", "resume-save", true);
    db.call("task.put",json!({"id":"save","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"回复","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let dir = base
        .join("history")
        .join(codexly_service::encoding::encode_lower_hex(Sha256::digest(
            b"save",
        )));
    let mut peer = Peer::new(root);
    let mut first = Value::Null;
    let mut completed = Vec::new();
    for text in ["first", "next"] {
        let mut request = start(root, 2, "temporary");
        request["method"] = json!("prompt.start");
        request["params"] = json!({"taskId":"save","input":{"text":text,"images":[],"files":[],"skills":[],"textAttachments":[]}});
        peer.send(request).await;
        let mut file = dir.clone();
        loop {
            let f = peer.read().await;
            if f.get("catalogId").is_some() {
                peer.send(db.acp_response(f).await).await;
                continue;
            }
            assert!(f.get("error").is_none(), "{f}");
            let event = &f["event"];
            match event["type"].as_str() {
                Some("message.delta") if text == "first" => {
                    first = event["turnId"].clone();
                    let head: Value =
                        serde_json::from_slice(&std::fs::read(dir.join("current")).unwrap())
                            .unwrap();
                    file = dir.join(format!("{}.jsonl", head["generation"].as_str().unwrap()));
                    std::fs::rename(&file, dir.join("backup")).unwrap();
                    std::fs::write(agents.join("methods.finish"), []).unwrap();
                }
                Some("provider.error") => {
                    assert_eq!(text, "first");
                    std::fs::rename(dir.join("backup"), &file).unwrap();
                    let page = read_history(
                        &mut peer,
                        &db,
                        root,
                        "temporary",
                        json!({"taskId":"save","localOnly":true}),
                    )
                    .await;
                    assert_eq!(page["result"]["turns"][0]["id"], first);
                    assert_eq!(page["result"]["turns"][0]["items"][1]["text"], "first");
                    break;
                }
                Some("turn.completed") => {
                    assert_eq!(text, "next");
                    completed.push(event["turnId"].clone());
                    if completed.len() == 2 {
                        break;
                    }
                }
                _ => (),
            }
        }
    }
    assert_eq!(completed[0], first);
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"save","localOnly":true}),
    )
    .await;
    assert_eq!(
        page["result"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].clone())
            .collect::<Vec<_>>(),
        completed
    );
    peer.finish(true).await;
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/prompt")
            .count(),
        2
    );
}

#[tokio::test]
async fn explicit_model_recovers_from_removed_default_and_stale_catalog() {
    for (field, stale) in [
        ("initialConfig", false),
        ("configOverrides", false),
        ("configOverrides", true),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let base = root.join("宿主 data");
        let agents = base.join("agents");
        register_peer(
            &agents,
            "acp-custom",
            if stale {
                "resume-refresh"
            } else {
                "resume-save"
            },
            true,
        );
        let session = stale.then_some("hidden-session");
        std::fs::create_dir_all(base.join("settings")).unwrap();
        std::fs::write(
            base.join("settings/acp-custom.json"),
            r#"{"version":1,"configured":true,"values":{"pick":"gone","effort":"high"}}"#,
        )
        .unwrap();
        db.call("task.put",json!({"id":"chat","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":session,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        let mut request = start(root, 1, "temporary");
        request["method"] = json!("prompt.start");
        request["params"] = json!({"taskId":"chat",(field):{"pick":"b"},"input":{"text":"case","skills":[],"files":[],"images":[],"textAttachments":[]}});
        peer.send(request).await;
        loop {
            let f = peer.read().await;
            if f.get("catalogId").is_some() {
                peer.send(db.acp_response(f).await).await;
            } else if f["event"]["type"] == "turn.completed" {
                break;
            } else {
                assert!(
                    f.get("error").is_none() && f["event"]["type"] != "provider.error",
                    "{field} {f}"
                );
            }
        }
        peer.finish(true).await;
        assert_eq!(
            std::fs::read_to_string(agents.join("methods"))
                .unwrap()
                .matches("session/prompt")
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn native_account_reset_preserves_unrelated_settings_and_failed_login() {
    let (engine, file, config) = (
        "codex",
        ".codex/config.toml",
        "model_provider = \"custom\"\nmodel = \"keep\"\n[model_providers.custom]\nname = \"Codexly\"\nbase_url = \"https://gateway.example\"\n",
    );
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = root.join("宿主 data/agents");
    let path = root.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut peer = Peer::new(root);
    for (method, mode) in [
        ("agent.authenticate", "fail"),
        ("agent.authenticate", "normal"),
        ("agent.logout", "normal"),
    ] {
        register_peer(&dir, engine, mode, true);
        std::fs::write(&path, config).unwrap();
        let mut params = json!({"engine":engine});
        if method == "agent.authenticate" {
            params["methodId"] = json!("api-key");
            params["credentials"] = json!({"apiKey":"test-key"});
        }
        let reply = peer.agents(&db, method, params).await;
        let after = std::fs::read_to_string(&path).unwrap();
        if mode == "fail" {
            assert!(reply.get("error").is_some());
            assert_eq!(after, config);
        } else {
            assert_eq!(reply["result"], json!({}), "{reply}");
            assert!(
                after.contains("model_provider = \"openai\"")
                    && after.contains("[model_providers.custom]")
                    && after.contains("keep"),
                "{after}"
            );
        }
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn codex_resume_routes_only_the_old_session_to_the_current_gateway() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "codex", "native", true);
    let mut peer = Peer::new(root);
    let home = root.join(".codex");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("config.toml"),
        "profile='work'\n[profiles.work]\nmodel_provider='openai'\n",
    )
    .unwrap();
    let reply=peer.agents(&db,"providers.set",json!({"engine":"codex","config":{"providerId":"openai","apiType":"openai","baseUrl":"https://current.example/v1","headers":{"Authorization":"Bearer secret-key","X-Test":"secret-header"}}})).await;
    assert_eq!(reply["result"]["restartRequired"], false, "{reply}");
    let config = std::fs::read_to_string(home.join("config.toml")).unwrap();
    let doc = config.parse::<toml_edit::DocumentMut>().unwrap();
    assert_eq!(
        doc["profiles"]["work"]["model_provider"].as_str(),
        Some("OpenAI")
    );
    assert_eq!(
        doc["model_providers"]["OpenAI"]["base_url"].as_str(),
        Some("https://current.example/v1")
    );
    let mut registration = register_peer(&agents, "codex", "resume-route", true);
    registration["env"]["CODEX_CONFIG"] =
        json!(r#"{"model_reasoning_effort":"high","thread_unload_delay_secs":60}"#);
    std::fs::write(agents.join("codex.json"), registration.to_string()).unwrap();
    db.call("task.put",json!({"id":"chat","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"chat"})).await;
    assert!(
        page["result"]["turns"]
            .as_array()
            .is_some_and(|v| !v.is_empty()),
        "{page}"
    );
    let reply = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        json!({"taskId":"chat"}),
    )
    .await;
    assert!(reply.get("result").is_some(), "{reply}");
    for n in 1..=2 {
        let mut request = start(root, n, "temporary");
        request["method"] = json!("prompt.start");
        request["params"] = json!({"taskId":"chat","input":{"text":"case","skills":[],"files":[],"images":[],"textAttachments":[]}});
        peer.send(request).await;
        loop {
            let f = peer.read().await;
            if f.get("catalogId").is_some() {
                peer.send(db.acp_response(f).await).await;
            } else if f["event"]["type"] == "turn.completed" {
                break;
            } else {
                assert!(
                    f.get("error").is_none() && f["event"]["type"] != "provider.error",
                    "{f}"
                );
            }
        }
    }
    // 旧会话临时使用 previous 续聊，不得把该 ID 带给随后创建的会话。
    db.call("task.put",json!({"id":"fresh","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"新任务","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let fresh = task_request(
        &mut peer,
        &db,
        root,
        "temporary",
        "session.config.read",
        json!({"taskId":"fresh"}),
    )
    .await;
    assert!(fresh.get("result").is_some(), "{fresh}");
    peer.finish(true).await;
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("thread/start").count(), 1, "{log}");
    assert_eq!(log.matches("turn/start").count(), 2);
    assert_eq!(log.matches("thread/read").count(), 2);
    assert_eq!(log.matches("thread/resume").count(), 4, "{log}");
    assert_eq!(
        std::fs::read_to_string(home.join("config.toml")).unwrap(),
        config
    );
}

#[tokio::test]
async fn provider_retry_is_bound_to_the_engine_session_and_reason() {
    for (engine, mode, attempts) in [
        ("codex", "resume-deny-policy", 1),
        ("codex", "resume-deny-other", 1),
        ("acp-custom", "resume-deny-repeat", 1),
        ("codex", "resume-deny-repeat", 2),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        register_peer(&agents, engine, mode, true);
        db.call("task.put",json!({"id":"chat","provider":engine,"projectId":null,"cwd":root,"sessionId":"hidden-session","title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        let reply = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            json!({"taskId":"chat"}),
        )
        .await;
        assert!(reply.get("error").is_some(), "{reply}");
        peer.finish(true).await;
        let log = std::fs::read_to_string(agents.join("methods")).unwrap();
        assert_eq!(
            log.matches(if engine == "codex" {
                "thread/resume"
            } else {
                "session/resume"
            })
            .count(),
            attempts,
            "{engine} {mode} {log}"
        );
        assert!(!log.contains("session/new"));
    }
}

#[tokio::test]
async fn codex_isolated_resume_preserves_the_original_account_and_history() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "codex", "resume-isolated", true);
    let home = root.join(".codex");
    std::fs::create_dir_all(home.join("sessions")).unwrap();
    std::fs::write(home.join("sessions/history"), "keep").unwrap();
    std::fs::write(home.join("auth.json"), "original").unwrap();
    let config = r#"profile = "work"
[profiles.work]
model_provider = "current"
[model_providers.current]
base_url = "https://current.example/v1"
experimental_bearer_token = "secret-current"
[model_providers.old]
base_url = "https://old.example"
experimental_bearer_token = "secret-old"
"#;
    std::fs::write(home.join("config.toml"), config).unwrap();
    db.call("task.put",json!({"id":"chat","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    for target in ["old", "openai", "old.gateway", "旧网关"] {
        std::fs::write(agents.join("methods.target"), target).unwrap();
        let reply = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.config.read",
            json!({"taskId":"chat"}),
        )
        .await;
        assert!(reply.get("result").is_some(), "{target} {reply}");
        let homes = std::fs::read_to_string(agents.join("methods.homes")).unwrap();
        assert!(homes.lines().all(|h| !Path::new(h).exists()));
    }
    peer.finish(true).await;
    assert_eq!(
        std::fs::read_to_string(home.join("auth.json")).unwrap(),
        "original"
    );
    assert_eq!(
        std::fs::read_to_string(home.join("config.toml")).unwrap(),
        config
    );
    assert_eq!(
        std::fs::read_to_string(home.join("sessions/history")).unwrap(),
        "keep"
    );
}

#[tokio::test]
async fn codex_requires_an_explicit_key_before_replacing_native_credentials() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    let mut record = register_peer(&agents, "codex", "native", true);
    record["env"] = json!({"GATEWAY_KEY":"test-secret-key","TEAM_HEADER":"test-secret-team"});
    std::fs::write(agents.join("codex.json"), record.to_string()).unwrap();
    let home = root.join(".codex");
    std::fs::create_dir_all(&home).unwrap();
    let path = home.join("config.toml");
    let original = r#"model_provider = "OpenAI"
[model_providers.OpenAI]
name = "Codexly"
wire_api = "responses"
base_url = "https://current.example"
env_key = "GATEWAY_KEY"
env_http_headers = { X-Team = "TEAM_HEADER" }
"#;
    let mut peer = Peer::new(root);
    std::fs::write(&path, original).unwrap();
    let page = peer
        .agents(&db, "agent.inspect", json!({"engine":"codex"}))
        .await;
    assert_eq!(page["result"]["connection"]["hasCredentials"], true);
    assert!(!page.to_string().contains("test-secret"));
    for (url, headers) in [
        ("https://other.example", None),
        ("https://current.example", None),
        ("https://other.example", Some(json!({}))),
        ("https://other.example", Some(json!({"X-Team":"test"}))),
        (
            "https://other.example",
            Some(json!({"Authorization":"Bearer   "})),
        ),
        ("https://other.example", Some(json!({"X-API-Key":"  "}))),
    ] {
        let mut config = json!({"providerId":"openai","apiType":"openai","baseUrl":url});
        if let Some(headers) = headers {
            config["headers"] = headers;
        }
        let reply = peer
            .agents(
                &db,
                "providers.set",
                json!({"engine":"codex","config":config}),
            )
            .await;
        assert_eq!(reply["error"], "ACP_HOST_REQUEST_FAILED", "{reply}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
    }
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("providers/set")
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn prompt_reports_missing_executable_before_submission() {
    for (engine, session) in [
        ("acp-custom", None),
        ("acp-custom", Some("previous")),
        ("codex", None),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let agents = root.join("宿主 data/agents");
        let mut record = register_peer(&agents, engine, "resume", true);
        record["command"] = json!(root.join("missing-agent"));
        std::fs::write(agents.join(format!("{engine}.json")), record.to_string()).unwrap();
        db.call("task.put",json!({"id":"t","provider":engine,"projectId":null,"cwd":root,"sessionId":session,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        let frame = task_request(&mut peer,&db,root,"temporary","prompt.start",json!({"taskId":"t","idempotencyKey":"once","input":{"text":"你好","skills":[],"files":[],"images":[],"textAttachments":[]}})).await;
        assert_eq!(
            frame["error"], "ACP_COMMAND_NOT_FOUND",
            "{engine} {session:?} {frame}"
        );
        peer.finish(true).await;
    }
}
