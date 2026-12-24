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
        let mut child = Command::new(HOST)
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
    let mut peer = Peer::new(root.path());
    let ordinary = root.path().join("ordinary");
    std::fs::create_dir(&ordinary).unwrap();
    for path in [ordinary, root.path().join("linked tree")] {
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
name=${1%@*}
version=${1##*@}
if [ -f "$HOME/broken" ]; then version=0.0.0; fi
/bin/mkdir -p "node_modules/$name"
printf '{"name":"%s","version":"%s","bin":{"agent":"index.js"}}' "$name" "$version" > "node_modules/$name/package.json"
echo ok > "node_modules/$name/index.js"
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
import {appendFileSync} from "node:fs";
import {createServer} from "node:http";
const [mode,log]=process.argv.slice(2);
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
   if(mode==="replay")agentCapabilities.loadSession=true;
   send({id,result:{protocolVersion:mode==="v2"?2:1,agentInfo:{name:"fixture",version:"1",_meta:{secret:"private"}},agentCapabilities,
    authMethods:[{id:"api-key",name:"key"},{id:"browser",name:"login",_meta:{secret:"private"}},{type:"terminal",id:"tty",name:"terminal",args:["private"]}]}});
   if(mode==="legacy")send({method:"_auth/status_update",params:{authStatus:{kind:"gateway",label:"Custom",token:"private",account:{email:"a@b",plan:"pro",id:"private"}}}});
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
 }else if(method==="session/new"){
   if(params.mcpServers.length!==0)process.exit(5);
   if(mode==="signed-out")send({id,error:{code:-32000,message:"not signed in"}});
   else send({id,result:{sessionId:"hidden-session",_meta:{antigravity:{tier:"pro"}}}});
 }else if(method==="session/close"){
   if(params.sessionId!=="hidden-session")process.exit(6);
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
#[tokio::test]
async fn antigravity_probe_registers_only_successful_sessions_and_closes_them() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let db = LocalCatalog::at(root.path()).unwrap();
    let mut peer = Peer::new(root.path());
    let engine = "acp-antigravity-acp";
    for mode in ["signed-out", "agy"] {
        let mut input = register_peer(&dir, engine, mode, true);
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
        let profile = peer
            .agents(&db, "agent.inspect", json!({"engine":engine}))
            .await;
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
        "initialize\nsession/new\ninitialize\nsession/new\nsession/close\n"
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
