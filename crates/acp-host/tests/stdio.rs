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
}

impl Peer {
    fn new(path: &Path) -> Self {
        Self::started(path, "")
    }
    fn started(path: &Path, start: &str) -> Self {
        let mut command = Command::new(HOST);
        if path.join("bin space/npm").exists() {
            // 模拟离线安装，禁止测试宿主访问真实 npm 源。
            command
                .env("HTTPS_PROXY", "http://127.0.0.1:0")
                .env("https_proxy", "http://127.0.0.1:0")
                .env("NO_PROXY", "")
                .env("no_proxy", "");
        }
        let mut child = command
            .env_remove("CODEX_PATH")
            .env_remove("CODEX_CONFIG")
            .env_remove("MODEL_PROVIDER")
            .env_remove("OPENAI_BASE_URL")
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("ANTHROPIC_AUTH_TOKEN")
            .env_remove("ANTHROPIC_BASE_URL")
            .env_remove("ANTHROPIC_CUSTOM_HEADERS")
            .env_remove("CLAUDE_CODE_OAUTH_TOKEN")
            .env_remove("CLAUDE_CODE_USE_BEDROCK")
            .env_remove("CLAUDE_CODE_USE_VERTEX")
            .env_remove("ANTHROPIC_VERTEX_BASE_URL")
            .env_remove("ANTHROPIC_BEDROCK_BASE_URL")
            .env_remove("AWS_BEARER_TOKEN_BEDROCK")
            .env("CODEXLY_APP_STARTED_AT_MS", start)
            .env("PATH", path.join("bin space"))
            .env("SHELL", path.join("test-shell"))
            .env("CODEX_HOME", path.join(".codex"))
            .env("CLAUDE_CONFIG_DIR", path.join(".claude"))
            .env_remove("OPENCODE_CONFIG")
            .env_remove("OPENCODE_CONFIG_CONTENT")
            .env_remove("OPENCODE_CONFIG_DIR")
            .env_remove("CODEFREE_O_PATH")
            .env("OPENCODE_TEST_HOME", path)
            .env("HOME", path)
            .env("USERPROFILE", path)
            .arg(path.join("宿主 data"))
            .arg(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Self { child, output }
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
        let mut line = String::new();
        timeout(Duration::from_secs(5), self.output.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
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
    async fn agents(&mut self, db: &LocalCatalog, method: &str, params: Value) -> Value {
        self.send(json!({"id":7,"method":method,"params":params}))
            .await;
        loop {
            let frame = self.read().await;
            if frame.get("catalogId").is_none() {
                assert_eq!(frame["id"], 7);
                return frame;
            }
            self.send(db.acp_response(frame).await).await;
        }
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
        ["codex", "claude", "acp-antigravity-acp", "acp-codefree-o"]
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
    assert_eq!(result["error"], "ACP_HOST_REQUEST_FAILED");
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
    for name in ["codex-acp", "agy", "claude-agent-acp", "codefree-o-acp"] {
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
    std::fs::write(
        dir.join("claude.json"),
        r#"{"engine":"claude","removed":true}"#,
    )
    .unwrap();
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
        json!({"checked":1,"total":4})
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
    assert_eq!(rows[1]["detected"], false);
    assert_eq!(rows[2]["args"], json!(["acp"]));
    assert_eq!(rows[2]["enabled"], true);
    assert_eq!(rows[2]["name"], "旧入口");
    assert!(
        std::fs::read_to_string(agy)
            .unwrap()
            .contains("private-value")
    );
    assert_eq!(rows[3]["detected"], true);
    assert_eq!(rows[3]["installed"], true);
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
    assert_eq!(page["result"]["agents"][4]["engine"], "acp-other");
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
    let params = json!({"registration":{"engine":"claude","name":"local","command":"local","args":[],"enabled":false}});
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
    mark_removed(
        root.path(),
        &["claude", "acp-codefree-o", "acp-antigravity-acp"],
    );
    let db = LocalCatalog::at(root.path()).unwrap();
    let shell = root.path().join("test-shell");
    std::fs::write(
        &shell,
        r#"#!/bin/sh
printf 'startup noise\036relative:%s\037' "$HOME/shell bin"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();
    let bin = root.path().join("shell bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::copy(&shell, bin.join("codex-acp")).unwrap();
    let mut peer = Peer::new(root.path());
    let dir = root.path().join("宿主 data/agents");
    let page = peer
        .agents(&db, "agents.list", json!({"cached":true}))
        .await;
    assert_eq!(page["result"]["agents"][0]["installed"], false);
    let page = peer.agents(&db, "agents.list", json!({})).await;
    assert_eq!(
        page["result"]["agents"][0]["command"],
        json!(bin.canonicalize().unwrap().join("codex-acp"))
    );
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
    mark_removed(root.path(), &["acp-codefree-o", "acp-antigravity-acp"]);
    let db = LocalCatalog::at(root.path()).unwrap();
    let bin = root.path().join("bin space");
    std::fs::create_dir_all(&bin).unwrap();
    for name in ["codex-acp", "claude-agent-acp"] {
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
        root.path().join("宿主 data/agents/codex").display()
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
  /bin/cp -R "$HOME/dependencies" node_modules/@openai
  echo 'echo "${CODEX_PATH:-missing}" > "$HOME/override"
exec "$REAL_NODE" "$HOME/宿主 data/agents/v1 peer.mjs" "$@"' > "node_modules/$name/index.js"
else
  echo ok > "node_modules/$name/index.js"
fi
"#).unwrap();
    for name in ["node", "npm"] {
        std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn npm_install_retries_in_clean_revision_and_failed_repair_preserves_record() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    std::fs::write(root.path().join("fallback"), "").unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"claude"});
    let result = peer.agents(&db, "agents.install", params.clone()).await;
    let row = &result["result"]["agents"][1];
    assert_eq!(row["installed"], true, "{result}");
    assert_eq!(row["enabled"], false);
    assert_eq!(row["version"], row["installedVersion"]);
    let dir = root.path().join("宿主 data/agents");
    let runtime = dir.join("runtimes/claude");
    let file = dir.join("claude.json");
    let before = std::fs::read(&file).unwrap();
    let second = peer.agents(&db, "agents.install", params.clone()).await;
    assert_eq!(second, result);
    let calls = std::fs::read_to_string(root.path().join("calls")).unwrap();
    assert_eq!(calls.lines().count(), 2);
    assert!(calls.contains("registry.npmmirror.com"));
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
    let new_entry = &repaired["result"]["agents"][1]["args"][0];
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
    assert!(
        std::fs::read_to_string(root.path().join("calls"))
            .unwrap()
            .contains("@openai/codex@0.178.0")
    );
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
    peer.send(json!({"id":1,"method":"agents.install","params":{"engine":"claude"}}))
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
        mark_removed(root.path(), &["codex", "claude", "acp-antigravity-acp"]);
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
    let file = dir.join("claude.json");
    let mut peer = Peer::new(root.path());
    let page = peer
        .agents(&db, "agents.install", json!({"engine":"claude"}))
        .await;
    peer.finish(true).await;
    let mut old: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    old["managed"]["version"] = json!("0.1.0");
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
    assert_eq!(current["result"]["agents"][1]["installedVersion"], "0.1.0");
    peer.finish(true).await;
    let mut restarted = Peer::started(root.path(), "1");
    assert_eq!(
        restarted.agents(&db, "agents.list", cached.clone()).await,
        current
    );
    restarted.finish(true).await;
    let mut next = Peer::started(root.path(), "4102444800000");
    let after = next.agents(&db, "agents.list", cached).await;
    let active = &after["result"]["agents"][1];
    assert_eq!(
        active["installedVersion"],
        page["result"]["agents"][1]["version"]
    );
    assert_ne!(active["args"], old["args"]);
    assert_eq!(active["environmentKeys"], json!(["TOKEN"]));
    assert_eq!(
        serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap(),
        old
    );
    next.finish(true).await;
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
    mark_removed(root.path(), &["codex", "claude", "acp-antigravity-acp"]);
    let db = LocalCatalog::at(root.path()).unwrap();
    npm_fixture(root.path());
    std::fs::write(root.path().join("fallback"), "").unwrap();
    let bin = root.path().join("bin space");
    std::fs::copy(bin.join("node"), bin.join("codefree-o")).unwrap();
    let mut peer = Peer::new(root.path());
    let page = peer.agents(&db, "agents.list", json!({})).await;
    let row = &page["result"]["agents"][3];
    assert_eq!(row["installed"], true, "{page}");
    assert_eq!(row["enabled"], false);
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
        peer.send(json!({"id":id,"method":"agents.install","params":{"engine":"claude"}}))
            .await;
    }
    let mut results = Vec::new();
    while results.len() < 2 {
        let frame = peer.read().await;
        if frame.get("catalogId").is_some() {
            peer.send(db.acp_response(frame).await).await;
        } else {
            assert_eq!(frame["result"]["agents"][1]["installed"], true);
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
    let mut original = register_peer(&dir, "codex", "normal", true);
    let entry = dir.join("runtimes/codex/node_modules/@agentclientprotocol/codex-acp/index.js");
    let custom = root.path().join("custom codex");
    original["args"][0] = json!(entry);
    original["env"] = json!({"CODEX_PATH":custom,"REAL_NODE":original["command"]});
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
    std::fs::create_dir_all(modules.join("codex")).unwrap();
    std::fs::write(
        modules.join("codex/package.json"),
        r#"{"version":"0.178.0"}"#,
    )
    .unwrap();
    std::fs::write(native.join("package.json"), "{}").unwrap();
    for name in ["codex", "codex-code-mode-host"] {
        let path = bin.join(name);
        std::fs::write(&path, "").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    // 停用状态不能被普通查询修复或启用。显式启用需验证新适配器，保留原来的私有环境。
    let mut disabled = original.clone();
    disabled["enabled"] = json!(false);
    std::fs::write(&file, disabled.to_string()).unwrap();
    assert!(peer.agents(&db, "agent.inspect", params.clone()).await["error"].is_string());
    let enabled = peer
        .agents(&db, "agents.configure", json!({"registration":original}))
        .await;
    assert_eq!(enabled["result"]["agents"][0]["enabled"], true, "{enabled}");
    let recorded_path = || {
        std::fs::read_to_string(root.path().join("override"))
            .unwrap()
            .trim()
            .to_owned()
    };
    assert_eq!(recorded_path(), "missing");
    let record: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(record["env"], original["env"]);
    assert_eq!(record["args"][1], "normal");
    assert_ne!(record["args"][0], original["args"][0]);
    assert!(record["managed"]["revision"].is_string());
    std::fs::write(&custom, "").unwrap();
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
}

fn register_peer(dir: &Path, engine: &str, mode: &str, enabled: bool) -> Value {
    let node = std::process::Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    let node = String::from_utf8(node.stdout).unwrap();
    std::fs::create_dir_all(dir).unwrap();
    let fixture = dir.join("v1 peer.mjs");
    std::fs::write(&fixture,r#"
import {createInterface} from "node:readline";
import {appendFileSync,readFileSync} from "node:fs";
import {createServer} from "node:http";
const [mode,log]=process.argv.slice(2);
let model="a",effort="low",flag=false;
function configOptions(){
 const levels=model==="a"?["low"]:["low","high"];
 return [
   {id:"effort",category:"thought_level",type:"select",name:"Effort",currentValue:effort,options:levels.map(value=>({value,name:value==="low"?"Low":"High"}))},
   {id:"pick",category:"model",type:"select",name:"Model",currentValue:model,options:[{group:"g",name:"Group",options:[{value:"a",name:"A"},{value:"b",name:"B"}]}]},
   {id:"flag",type:"boolean",name:"Flag",currentValue:flag}
 ];
}
let current=null;
const send=msg=>console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
createInterface({input:process.stdin}).on("line",line=>{
 const {method,id,params,result,error}=JSON.parse(line);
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
 if(process.env.CODEXLY_LAN_PASSWORD)process.exit(1);
 if(method==="initialize"){
   const c=params.clientCapabilities;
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
   if(mode==="settings-history")agentCapabilities.sessionCapabilities.list={};
   if(mode==="replay")agentCapabilities.loadSession=true;
   if(mode.startsWith("load-")){agentCapabilities.loadSession=true;agentCapabilities.sessionCapabilities={close:{}};}
   if(mode.startsWith("resume"))agentCapabilities.sessionCapabilities={resume:{},close:{}};
   send({id,result:{protocolVersion:mode==="v2"?2:1,agentInfo:{name:"fixture",version:"1",_meta:{secret:"private"}},agentCapabilities,
    authMethods:[{id:"api-key",name:"key"},{id:"browser",name:"login",_meta:{secret:"private"}},{type:"terminal",id:"tty",name:"terminal",args:["private"]}]}});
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
     {providerId:"main",supported:["anthropic","bedrock","vertex"],required:false,current}]}});
 }else if(mode==="native" && method==="providers/set"){
   const {baseUrl,apiType,headers}=params;
   if(baseUrl==="https://first.example" && headers?.Authorization!=="Bearer private")process.exit(30);
   if(baseUrl==="https://second.example" && headers?.Authorization)process.exit(31);
   current={apiType,baseUrl};
   send({id,result:{}});
 }else if(mode==="native" && method==="providers/disable"){
   current=null;
   send({id,result:{}});
 }else if(method==="providers/list"){
   send({id,result:{providers:[
     {providerId:"gateway",supported:["openai"],required:false,current,_meta:{token:"private"}},
     {providerId:"main",supported:["anthropic"],required:true,current:null}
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
 }else if(method==="session/load"){
   if(params.sessionId!=="hidden-session" || params.cwd!==process.cwd())process.exit(30);
   const chunk=(sessionUpdate,messageId,text,sessionId=params.sessionId)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate,messageId,content:{type:"text",text}}}});
   chunk("user_message_chunk","private","private","other-session");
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
     tool({sessionUpdate:"tool_call_update",toolCallId:"edit",status:"completed",rawOutput:"完成"});
     chunk("agent_message_chunk",undefined,"束");
     tool({sessionUpdate:"tool_call",toolCallId:"read",title:"未完成"});
     chunk("agent_message_chunk","final","尾");
     chunk("agent_message_chunk","final","声");
     send({id,result:{}});
     return;
   }
   for(let i=0;i<(mode==="load-short"?20:22);i++){
     chunk("user_message_chunk","user-"+i,'<codexly-global-instructions length="3">\n🙂a\n</codexly-global-instructions>\n\n');
     chunk("user_message_chunk","user-"+i,"重复问题");
     chunk("agent_message_chunk",undefined,"回复");
     chunk("agent_message_chunk",undefined,"🙂");
   }
   if(mode==="load-tool")send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"tool_call"}}});
   send(mode==="load-error"?{id,error:{code:-32603,message:"private"}}:{id,result:{}});
 }else if(method==="session/prompt"){
   if(params.sessionId!=="hidden-session" || params.prompt.length!==1 || params.prompt[0].text!=="你好" || params.prompt[0].type!=="text")process.exit(32);
   const chunk=(sessionId,text,sessionUpdate="agent_message_chunk")=>send({method:"session/update",params:{sessionId,update:{sessionUpdate,content:{type:"text",text}}}});
   chunk("other","private");
   chunk(params.sessionId,"摘要","agent_thought_chunk");
   chunk(params.sessionId,"你好");
   chunk(params.sessionId,"🙂");
   send(mode==="resume-prompt-error"?{id,error:{code:-32603,message:"private"}}:{id,result:{stopReason:"end_turn"}});
 }else if(method==="session/resume"){
   if((mode!=="resume-cap" && params.sessionId!=="hidden-session") || (params.mcpServers??[]).length!==0 || params.cwd!==process.cwd())process.exit(29);
   if(mode==="resume-watch"){
     const notify=(sessionId,update)=>send({method:"session/update",params:{sessionId,update}});
     notify(params.sessionId,{sessionUpdate:"available_commands_update",availableCommands:[{name:"review",description:"test",input:{hint:"file",extra:"private"},extra:"private"}]});
     notify(params.sessionId,{sessionUpdate:"session_info_update",updatedAt:"2026-12-23T00:00:00Z",title:"private"});
     notify("other-session",{sessionUpdate:"available_commands_update",availableCommands:[]});
     notify("other-session",{sessionUpdate:"session_info_update",updatedAt:null});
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
 }else if(method==="session/new"){
   if(params.mcpServers.length!==0)process.exit(5);
   if(mode==="resume-lost")process.exit(0);
   if(mode==="resume-late"){
     const wait=setInterval(()=>{
       try{readFileSync(log+".release");}catch{return;}
       clearInterval(wait);
       send({id,result:{sessionId:"hidden-session",configOptions:configOptions()}});
     },10);
     return;
   }
   if(mode==="resume-first" || mode==="resume-config-error"){
     if(params.cwd!==process.cwd())process.exit(31);
     const notify=(sessionId,name)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[{name,description:"test"}]}}});
     notify("hidden-session","review");
     notify("other","private");
     send({method:"session/update",params:{sessionId:"hidden-session",update:{sessionUpdate:"config_option_update",configOptions:configOptions()}}});
     send({id,result:{sessionId:"hidden-session",configOptions:configOptions()}});
     return;
   }
   if(mode==="settings-preview"){
     appendFileSync(log+".cwd",params.cwd+"\n");
     const announce=(sessionId,name)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[{name,description:"test",input:{hint:"file",extra:"private"},extra:"private"}]}}});
     announce("hidden-session","review");
     announce("other","private");
   }
   if(mode==="modes")send({id,result:{sessionId:"hidden-session",modes:{currentModeId:"ask",availableModes:[{id:"ask",name:"Ask"},{id:"plan",name:"Plan"}]}}});
   else if(mode.startsWith("settings"))send({id,result:{sessionId:"hidden-session",configOptions:configOptions()}});
   else if(mode==="signed-out")send({id,error:{code:-32000,message:"not signed in"}});
   else send({id,result:{sessionId:"hidden-session",_meta:{antigravity:{tier:"pro"}}}});
 }else if(method==="session/close"){
   if(mode!=="resume-cap" && params.sessionId!=="hidden-session")process.exit(6);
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
   if(params.methodId!=="api-key"||params._meta["api-key"].apiKey!=="test-key")process.exit(3);
   if(mode==="fail")send({id,error:{code:-32603,message:"private test-key"}});
   else send({id,result:{}});
 }else if(method==="logout")send({id,result:{}});
 else process.exit(4);
});
"#).unwrap();
    let registration = json!({"engine":engine,"name":"local","command":node.trim(),"args":[fixture,mode,dir.join("methods")],"enabled":enabled});
    std::fs::write(dir.join(format!("{engine}.json")), registration.to_string()).unwrap();
    registration
}

#[tokio::test]
async fn doctor_only_initializes_enabled_curated_agents_and_rejects_v2() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("engines/acp/agents");
    register_peer(&dir, "codex", "normal", true);
    register_peer(&dir, "claude", "v2", false);
    register_peer(&dir, "acp-custom", "v2", true);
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
        json!({"protocol":"codexly-acp-host/1","agents":[{"engine":"codex","name":"fixture","protocolVersion":1}]})
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("methods")).unwrap(),
        "initialize\n"
    );
    register_peer(&dir, "codex", "v2", true);
    let failed = command.output().await.unwrap();
    assert!(!failed.status.success());
    assert!(failed.stdout.is_empty());
    assert!(!root.path().join("state-v2.sqlite3").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn quota_cancellation_does_not_launch_native_fallback() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut registration = register_peer(&dir, "codex", "quota-wait", true);
    let cli = root.path().join("fallback");
    std::fs::write(&cli, "#!/bin/sh\necho called > \"$HOME/called\"\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
    registration["env"] = json!({"CODEX_PATH":cli});
    std::fs::write(dir.join("codex.json"), registration.to_string()).unwrap();
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":1,"method":"agent.quota","params":{"engine":"codex"}}))
        .await;
    timeout(Duration::from_secs(5), async {
        while !std::fs::read_to_string(dir.join("methods"))
            .unwrap_or_default()
            .contains("quota/status")
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.send(json!({"cancelId":1})).await;
    assert!(peer.read().await["error"].is_string());
    peer.finish(true).await;
    assert!(!root.path().join("called").exists());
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
   if(q.method==='initialize'){send({id:1,result:{}});return;}
   if(q.method==='initialized'){ready=true;return;}
   assert(ready);
   assert.deepEqual(q,{id:2,method:"account/rateLimits/read"});
   if(process.env.SIGNED_OUT)send({id:2,error:{message:"not logged in private"}});
   else send({id:2,result:{rateLimitsByLimitId:{
     codex:{primary:{windowDurationMins:10080,usedPercent:100,resetsAt:1800000000}},
     spark:{limitName:"Spark",primary:{windowDurationMins:300,usedPercent:70,resetsAt:1800000060}}}}});
 }else{
   assert(args.includes("--no-session-persistence")&&args.includes("--strict-mcp-config"));
   assert.deepEqual(q,{type:"control_request",request_id:"quota",request:{subtype:"get_usage",skip_behaviors:true}});
   send({type:"control_response",response:{request_id:"quota",subtype:"success",response:{
     rate_limits_available:true,rate_limits:{five_hour:{utilization:12.5,resets_at:1800000000000},
     model_scoped:[{display_name:"Test",utilization:50,resets_at:"2027-01-15T16:00:00+08:00"}]}}}});
 }
});
"#).unwrap();
    for (engine, key) in [
        ("claude", "CLAUDE_CODE_EXECUTABLE"),
        ("codex", "CODEX_PATH"),
    ] {
        let mut record = register_peer(&dir, engine, "minimal", true);
        record["env"] = json!({"REAL_NODE":record["command"],(key):cli});
        let file = dir.join(format!("{engine}.json"));
        std::fs::write(&file, record.to_string()).unwrap();
        let params = json!({"engine":engine});
        let page = peer.agents(&db, "agent.quota", params.clone()).await;
        let view = &page["result"];
        if engine == "codex" {
            assert_eq!(view["sevenDay"], 0, "{page}");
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
        } else {
            assert_eq!(view["fiveHour"], 87.5, "{page}");
            assert_eq!(view["fiveHourResetAt"], "2027-01-15T08:00:00.000Z");
            assert_eq!(
                view["meters"][0],
                json!({"label":"Test","remaining":50,"resetAt":"2027-01-15T08:00:00.000Z"})
            );
        }
    }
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
    let legacy = root.path().join("engines/claude");
    std::fs::create_dir_all(&legacy).unwrap();
    let old = legacy.join("preferences.json");
    std::fs::write(&old, r#"{"permissionMode":"plan","unknown":"private"}"#).unwrap();
    std::fs::write(
        root.path().join("agent-settings.json"),
        r#"{"version":1,"global":{"permissionMode":"plan","defaultAgent":"claude"}}"#,
    )
    .unwrap();
    let mut peer = Peer::new(root.path());
    for engine in ["codex", "claude"] {
        register_peer(&dir, engine, "modes", true);
        let page = peer
            .agents(&db, "settings.read", json!({"engine":engine}))
            .await;
        let current = if engine == "codex" { "ask" } else { "plan" };
        assert_eq!(
            page["result"]["configOptions"][0]["currentValue"], current,
            "{page}"
        );
        assert!(!page.to_string().contains("private"));
        assert!(!base.join("settings").exists());
    }
    let request = |mode: &str| json!({"engine":"claude","changes":{"permissionMode":mode}});
    let failed = peer
        .agents(&db, "agent.legacyDefaults", request("allow-all"))
        .await;
    assert!(failed["error"].is_string());
    assert!(!base.join("settings").exists());
    let page = peer
        .agents(&db, "agent.legacyDefaults", request("ask"))
        .await;
    assert_eq!(
        page["result"]["defaults"],
        json!({"_codexly_v1_mode":"ask"}),
        "{page}"
    );
    std::fs::write(&old, "{broken").unwrap();
    let page = peer
        .agents(&db, "settings.read", json!({"engine":"claude"}))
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
    let saved = json!({"version":1,"configured":false,"values":{},"legacy":{"model":"b","reasoningEffort":"high","permissionMode":"private"},"retainedValues":{"old":"private"}});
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
        json!(["permissionMode", "old"])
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
    register_peer(&dir, engine, "settings", true);
    let page = peer.agents(&db, "settings.write", write.clone()).await;
    assert_eq!(page["result"]["defaults"], write["values"], "{page}");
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
    register_peer(&dir, "codex", "unknown", true);
    let mut peer = Peer::new(root.path());
    peer.send(json!({"id":1,"method":"agent.inspect","params":{"engine":"codex"}}))
        .await;
    // 标准状态未知时，宿主最多再等 5.5 秒确认通知。
    let mut line = String::new();
    timeout(Duration::from_secs(9), peer.output.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let frame: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(frame["result"]["engine"], "codex");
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
        "initialize\ninitialize\ninitialize\nauthenticate\ninitialize\nauthenticate\ninitialize\nauth/status\nlogout\n"
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn enable_requires_identity_and_unchanged_registration() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    let mut peer = Peer::new(root.path());
    for mode in ["minimal", "push"] {
        let mut input = register_peer(&dir, "codex", mode, false);
        input["enabled"] = json!(true);
        let reply = peer
            .agents(&db, "agents.configure", json!({"registration":input}))
            .await;
        assert_eq!(reply["error"], "ACP_HOST_REQUEST_FAILED");
    }
    let mut input = register_peer(&dir, "codex", "normal", false);
    input["enabled"] = json!(true);
    peer.send(json!({"id":8,"method":"agents.configure","params":{"registration":input}}))
        .await;
    let read = peer.read().await;
    assert_eq!(read["operation"], "acp.storage.read");
    // 身份已确认但尚未获得目录锁，模拟其他宿主替换了命令。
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
    std::fs::write(&wrapper, "#!/bin/sh\nshift\nexec \"$@\"\n").unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    input["args"] = json!([
        "acp",
        input["command"],
        input["args"][0],
        mode,
        dir.join("methods")
    ]);
    input["command"] = json!(wrapper);
    std::fs::write(dir.join(format!("{engine}.json")), input.to_string()).unwrap();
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
                if frame["result"] != json!([]) && root.path().join("opened").exists() {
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
    for (engine, key, api) in [
        ("codex", "openai", "openai"),
        ("claude", "main", "anthropic"),
        ("claude", "anthropic", "vertex"),
    ] {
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
    for (engine, key, api, config, original) in [
        (
            "codex",
            "openai",
            "openai",
            ".codex/config.toml",
            "# keep\nprofile='work'\n[profiles.work]\nmodel_provider='mine' # selected\nmodel='keep'\n[model_providers.OpenAI]\nname='mine'\n",
        ),
        (
            "claude",
            "main",
            "anthropic",
            ".claude/settings.json",
            r#"{"env":{"OTHER":"keep"},"permissions":{"allow":[]}}"#,
        ),
    ] {
        let root = tempfile::tempdir().unwrap();
        let db = LocalCatalog::at(root.path()).unwrap();
        let dir = root.path().join("宿主 data");
        register_peer(&dir.join("agents"), engine, "native", true);
        let path = root.path().join(config);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, original).unwrap();
        let auth = path.with_file_name(if engine == "codex" {
            "auth.json"
        } else {
            ".credentials.json"
        });
        std::fs::write(&auth, "account").unwrap();
        let mut peer = Peer::new(root.path());
        let mut c = json!({"providerId":key,"apiType":api,"baseUrl":"https://first.example","headers":{"Authorization":"Bearer private"}});
        for url in [
            "https://first.example",
            "https://first.example",
            "https://second.example",
        ] {
            c["baseUrl"] = json!(url);
            let response = peer
                .agents(&db, "providers.set", json!({"engine":engine,"config":c}))
                .await;
            assert_eq!(
                response["result"]["restartRequired"], false,
                "{engine} {response}"
            );
            assert!(!response.to_string().contains("private"));
            let text = std::fs::read_to_string(&path).unwrap();
            assert!(text.contains("keep") && text.contains(url));
            assert_eq!(text.contains("private"), url.contains("first"));
            if engine == "codex" {
                assert!(
                    text.contains("# selected")
                        && text.contains("model_providers.Codexly")
                        && text.contains("name='mine'")
                )
            }
            let page = peer
                .agents(&db, "providers.list", json!({"engine":engine}))
                .await;
            assert!(!page.to_string().contains("private"));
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
            assert_eq!(
                profile["result"]["connection"],
                json!({"source":"native","apiType":api,"baseUrl":url,"hasCredentials":url.contains("first")})
            );
            c.as_object_mut().unwrap().remove("headers");
        }
        if engine == "claude" {
            for api in ["bedrock", "vertex"] {
                let route = json!({"providerId":"main","apiType":api,"baseUrl":"https://first.example","headers":{"Authorization":"Bearer private"}});
                let page = peer
                    .agents(
                        &db,
                        "providers.set",
                        json!({"engine":engine,"config":route}),
                    )
                    .await;
                assert!(page.get("result").is_some(), "{page}");
                let text = std::fs::read_to_string(&path).unwrap();
                let vars = serde_json::from_str::<Value>(&text).unwrap()["env"].clone();
                assert_eq!(vars["OTHER"], "keep");
                assert_eq!(vars[format!("CLAUDE_CODE_USE_{}", api.to_uppercase())], "1");
                assert_eq!(
                    vars.get("AWS_BEARER_TOKEN_BEDROCK").is_some(),
                    api == "bedrock"
                );
                assert_eq!(
                    vars.get("ANTHROPIC_CUSTOM_HEADERS").is_some(),
                    api == "vertex"
                );
            }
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
        assert!(
            text.contains("keep") && !text.contains("second.example") && !text.contains("private")
        );
        assert_eq!(std::fs::read_to_string(auth).unwrap(), "account");
        assert!(!dir.join(format!("settings/{engine}.json")).exists());
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn native_provider_rejects_concurrent_changes_and_invalid_files() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let dir = root.path().join("宿主 data/agents");
    register_peer(&dir, "claude", "native", true);
    let path = root.path().join(".claude/settings.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"claude","config":{"providerId":"main","apiType":"anthropic","baseUrl":"https://second.example"}});
    peer.send(json!({"id":8,"method":"providers.set","params":params}))
        .await;
    let read = peer.read().await;
    assert!(
        read["payload"]["key"]
            .as_str()
            .unwrap()
            .starts_with("native-config:")
    );
    std::fs::write(&path, "{}").unwrap();
    peer.send(db.acp_response(read).await).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
            assert!(frame.get("error").is_some());
            break;
        }
        peer.send(db.acp_response(frame).await).await;
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{}");
    for previous in [
        "{",
        r#"{"apiKeyHelper":"external"}"#,
        r#"{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"private"}}"#,
    ] {
        std::fs::write(&path, previous).unwrap();
        let reply = peer.agents(&db, "providers.set", params.clone()).await;
        assert_eq!(reply, json!({"id":7,"error":"ACP_HOST_REQUEST_FAILED"}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), previous);
    }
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
async fn snapshot_rechecks_native_files_after_probe_and_inside_storage_lock() {
    let root = tempfile::tempdir().unwrap();
    let db = LocalCatalog::at(root.path()).unwrap();
    let base = root.path().join("宿主 data");
    let dir = base.join("agents");
    let mut record = register_peer(&dir, "codex", "settings", true);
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
        let frame = peer.read().await;
        assert_eq!(frame["operation"], "acp.session.background", "{frame}");
        if id == 1 {
            std::fs::write(home.join("auth.json"), "{}").unwrap();
        }
        peer.send(db.acp_response(frame).await).await;
        if id == 1 {
            assert!(peer.read().await["error"].is_string());
        } else {
            for op in [
                "acp.storage.read",
                "acp.storage.claim",
                "acp.storage.release",
            ] {
                let frame = peer.read().await;
                assert_eq!(frame["operation"], op, "{frame}");
                if op == "acp.storage.claim" {
                    std::fs::write(home.join("config.toml"), "# edited").unwrap();
                }
                peer.send(db.acp_response(frame).await).await;
            }
            assert_eq!(peer.read().await["result"]["profile"]["engine"], "codex");
        }
        assert!(!base.join("settings-cache/codex.json").exists());
    }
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
  let model="old/team/base",fresh=false;
  const options=()=>[{id:"model",name:"Model",type:"select",category:"model",currentValue:model,
    options:["old/team/base","new/team/base","new/other",...(fresh?["new/latest"]:[])].map(value=>({value,name:value}))}];
  require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const {id,method,params}=JSON.parse(line);
    note(method);
    const send=result=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    if(method==="initialize")send({protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}},_meta:{"codexly.dev/codefree":1,"codexly.dev/signedIn":true}});
    else if(method==="session/new")send({sessionId:"hidden",configOptions:options()});
    else if(method==="_codefree/refreshModel"){
      if(params.id!=="hidden")process.exit(2);
      if(params.model==="new/bad")return send([{id:"model",type:"select",currentValue:"new/bad"}]);
      if(params.model!=="new/latest")return send(null);
      fresh=true;send(options());
    }else if(method==="session/set_config_option"){
      if(params.sessionId!=="hidden"||params.configId!=="model"||!options()[0].options.some(o=>o.value===params.value))process.exit(3);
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
    assert!(failed["error"].is_string());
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
    history_pages(
        &dir,
        json!({
            "first":{"sessions":[{"sessionId":"existing","cwd":cwd,"title":"旧标题"},{"sessionId":"hidden-session","cwd":cwd},{"sessionId":"new","cwd":cwd,"title":"新任务","updatedAt":"2026-01-02T08:00:00.125+08:00"}],"nextCursor":"two"},
            "two":{"sessions":[{"sessionId":"new","cwd":cwd,"title":"重复"},{"sessionId":"offline","cwd":cwd.join("missing"),"updatedAt":"invalid"}]}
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
        ("another", "root", "claude"),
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
    let mut pending = Vec::new();
    for _ in 0..3 {
        let frame = peer.read().await;
        assert!(frame["catalogId"].is_number(), "{frame}");
        pending.push(frame);
    }
    peer.send(json!({"cancelId":1})).await;
    assert_eq!(
        peer.read().await,
        json!({"id":1,"error":"ACP_HOST_REQUEST_FAILED"})
    );
    for frame in pending {
        peer.send(db.acp_response(frame).await).await;
    }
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
    request["params"] = params;
    peer.send(request).await;
    loop {
        let frame = peer.read().await;
        if frame.get("catalogId").is_none() {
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
    register_peer(&agents, "acp-custom", "resume", true);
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
    std::fs::remove_file(marker).unwrap();
    assert!(!agents.join("methods").exists());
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
        "initialize\nsession/resume\nsession/set_config_option\nsession/set_config_option\nsession/close\n"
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
    for mode in ["resume-fail", "replay"] {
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
        let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"cold"})).await;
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
        assert_eq!(
            read_history(&mut peer, &db, root, "temporary", json!({"taskId":"cold"})).await,
            page
        );
    }
    let log = std::fs::read_to_string(agents.join("methods")).unwrap();
    assert_eq!(log.matches("session/load").count(), 4);
    assert!(!log.contains("session/new"));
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
        json!({"path":"a.txt","kind":"update","diff":"--- a.txt\n+++ a.txt\n@@ -2,1 +2,1 @@\n-b\n+B\n"})
    );
    assert_eq!(items[5]["id"], "acp:message:assistant:segment-4");
    assert_eq!(items[5]["text"], "结束");
    assert_eq!(items[6]["status"], "failed");
    assert_eq!(items[7]["text"], "尾声");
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
    let p = json!({"taskId":"large","attachmentId":id,"maxBytes":7});
    let exported = task_request(&mut peer, &db, root, "temporary", method, p.clone()).await;
    assert_eq!(exported["result"]["attachment"], files[2]);
    let path = Path::new(exported["result"]["path"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(path).unwrap(), "🙂尾");
    std::fs::write(&blob, "1234567").unwrap();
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
        let params = json!({"taskId":"select"});
        let page = read_history(&mut peer, &db, root, "temporary", params.clone()).await;
        let turns = &page["result"]["turns"];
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
    let updated = task_request(&mut peer, &db, root, "p", method, params.clone()).await;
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
        let frame = peer.read().await;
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
    assert_eq!(peer.read().await["id"], 3);
    peer.send(json!({"cancelId":2})).await;
    assert_eq!(
        peer.read().await,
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
async fn session_config_capacity_falls_back_and_reuses_released_slot() {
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
    assert_eq!(log().matches("session/close").count(), 1);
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
    assert_eq!(log().matches("session/resume").count(), 10);
    for n in 1..9 {
        task_request(&mut peer, &db, root, "temporary", "task.release", lease(n)).await;
    }
    assert_eq!(log().matches("session/close").count(), 10);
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
    let mut record = json!({"version":1,"taskId":"first","provider":"codex","projectId":null,"cwd":root,"sessionId":"hidden-session","phase":"pending","firstPromptUnsent":true,"settings":{"version":1,"configured":true,"values":{"pick":"gone"}}});
    std::fs::write(&file, record.to_string()).unwrap();
    let params = json!({"taskId":"first"});
    let method = "session.config.read";
    let failed = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
    assert!(failed["error"].is_string(), "{failed}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), record.to_string());
    record["settings"]["values"]["pick"] = json!("b");
    std::fs::write(&file, record.to_string()).unwrap();
    for _ in 0..2 {
        let page = task_request(&mut peer, &db, root, "temporary", method, params.clone()).await;
        assert_eq!(page["result"][1]["currentValue"], "b", "{page}");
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
async fn session_state_first_creation_lost_response_blocks_duplicate_after_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let agents = root.join("宿主 data/agents");
    register_peer(&agents, "acp-custom", "resume-lost", true);
    db.call("task.put",json!({"id":"new","provider":"acp-custom","projectId":null,"cwd":root,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    for _ in 0..2 {
        let mut peer = Peer::new(root);
        let failed = task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "session.state.read",
            json!({"taskId":"new"}),
        )
        .await;
        assert!(failed["error"].is_string(), "{failed}");
        peer.finish(true).await;
    }
    assert!(db.call("task.read", json!({"id":"new"})).await.unwrap()["sessionId"].is_null());
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/new")
            .count(),
        1
    );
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
    assert!(
        !std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .contains("session/prompt")
    );
    for method in ["turn.start", "prompt.start"] {
        if method == "prompt.start" {
            register_peer(&agents, "acp-custom", "resume-prompt-error", true);
            params = json!({"taskId":"chat","input":input});
        }
        let mut request = start(root, 1, "temporary");
        request["method"] = json!(method);
        request["params"] = params.clone();
        peer.send(request.clone()).await;
        let mut acknowledged = false;
        let mut running = Value::Null;
        let mut deltas = String::new();
        let mut summary = String::new();
        let completed = loop {
            let f = peer.read().await;
            assert!(!f.to_string().contains("\"private\""), "{f}");
            if f.get("catalogId").is_some() {
                if f["operation"] == "task.patch" && f["payload"]["status"] == "active" {
                    let mut duplicate = request.clone();
                    duplicate["id"] = json!(3);
                    peer.send(duplicate).await;
                    assert_eq!(
                        peer.read().await,
                        json!({"id":3,"error":"ACP_HOST_REQUEST_FAILED"})
                    );
                }
                peer.send(db.acp_response(f).await).await;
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
            match e["type"].as_str().unwrap() {
                "turn.started" => running = e["payload"]["turn"].clone(),
                "message.delta" => deltas.push_str(e["payload"]["delta"].as_str().unwrap()),
                "reasoning.delta" => summary.push_str(e["payload"]["delta"].as_str().unwrap()),
                "turn.completed" => break e["payload"]["turn"].clone(),
                "item.started" | "item.completed" => {}
                _ => panic!("{f}"),
            }
        };
        assert_eq!(deltas, "你好🙂");
        assert_eq!(summary, "摘要");
        assert_eq!(completed["id"], running["id"]);
        assert_eq!(
            completed["status"],
            if method == "turn.start" {
                "completed"
            } else {
                "failed"
            }
        );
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
        assert_eq!(
            page["result"]["turns"].as_array().unwrap().last(),
            Some(&completed)
        );
    }
    assert_eq!(
        std::fs::read_to_string(agents.join("methods"))
            .unwrap()
            .matches("session/prompt")
            .count(),
        2
    );
    peer.finish(true).await;
}
