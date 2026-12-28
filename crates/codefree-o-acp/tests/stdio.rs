use agent_client_protocol::v1::schema::{
    CreateElicitationRequest, InitializeResponse, NewSessionResponse, RequestPermissionRequest,
    SessionNotification,
};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

struct Peer {
    child: Child,
    output: BufReader<ChildStdout>,
    root: tempfile::TempDir,
    notifications: Vec<Value>,
}
impl Peer {
    fn start(signed_out: bool, live: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_codefree-o-acp"));
        if !live {
            cmd.env("CODEFREE_O_PATH", "node")
                .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/serve.mjs"))
                .arg("acp");
        }
        if signed_out {
            cmd.env("SIGNED_OUT", "1");
        }
        let mut child = cmd
            .current_dir(root.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Self {
            root,
            child,
            output,
            notifications: vec![],
        }
    }

    async fn send(&mut self, mut frame: Value) {
        frame["jsonrpc"] = json!("2.0");
        self.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }

    async fn next(&mut self) -> Value {
        loop {
            let mut line = String::new();
            timeout(Duration::from_secs(120), self.output.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            assert!(!line.is_empty(), "适配器提前退出");
            let frame: Value = serde_json::from_str(&line).unwrap();
            if frame["method"] != "session/update" {
                return frame;
            }
            serde_json::from_value::<SessionNotification>(frame["params"].clone()).unwrap();
            self.notifications.push(frame["params"].clone());
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.notifications.clear();
        self.send(json!({"id":1,"method":method,"params":params}))
            .await;
        let frame = self.next().await;
        assert_eq!(frame["id"], 1, "{frame}");
        assert!(frame.get("error").is_none(), "{method}: {frame}");
        frame["result"].clone()
    }

    async fn initialize(&mut self) -> Value {
        let init=self.call("initialize",json!({"protocolVersion":1,"clientCapabilities":{"subagents":{},"session":{"compaction":{},"notices":{}},"elicitation":{"form":{}}}})).await;
        let manifest: Value = serde_json::from_str(include_str!(
            "../../../packages/codefree-o-acp/package.json"
        ))
        .unwrap();
        serde_json::from_value::<InitializeResponse>(init.clone()).unwrap();
        assert_eq!(init["agentInfo"]["version"], manifest["version"]);
        assert_eq!(init["protocolVersion"], 1);
        init
    }

    async fn new_session(&mut self) -> Value {
        self.call(
            "session/new",
            json!({"cwd":self.root.path(),"mcpServers":[]}),
        )
        .await
    }

    async fn prompt(&mut self, id: &str, text: &str) -> Value {
        self.call(
            "session/prompt",
            json!({"sessionId":id,"prompt":[{"type":"text","text":text}]}),
        )
        .await
    }

    fn updates(&self) -> impl Iterator<Item = &Value> {
        self.notifications.iter().map(|frame| &frame["update"])
    }

    fn message(&self) -> String {
        self.updates()
            .filter(|u| u["sessionUpdate"] == "agent_message_chunk")
            .filter_map(|u| u["content"]["text"].as_str())
            .collect()
    }

    async fn finish(mut self) {
        drop(self.child.stdin.take());
        assert!(
            timeout(Duration::from_secs(5), self.child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
    }
}

#[tokio::test]
async fn sessions_authentication_quota_commands_and_replay() {
    let mut peer = Peer::start(true, false);
    let init = peer.initialize().await;
    assert_eq!(init["_meta"]["codexly.dev/signedIn"], false);
    assert_eq!(init["authMethods"][0]["id"], "codefree-browser");
    peer.send(
        json!({"id":2,"method":"session/new","params":{"cwd":peer.root.path(),"mcpServers":[]}}),
    )
    .await;
    assert_eq!(peer.next().await["error"]["code"], -32000);
    peer.call("authenticate", json!({"methodId":"codefree-browser"}))
        .await;
    let first = peer.new_session().await;
    serde_json::from_value::<NewSessionResponse>(first.clone()).unwrap();
    assert_eq!(first["configOptions"][0]["currentValue"], "p/old");
    assert_eq!(first["configOptions"][3]["id"], "thought_level");
    let list = peer.call("session/list", json!({"cursor":""})).await;
    assert_eq!(list["nextCursor"], "two");
    assert_eq!(
        peer.call("_codexly/account/quota", json!({})).await["fiveHour"],
        75.0
    );
    assert_eq!(peer.prompt("s1", "/usage").await["stopReason"], "end_turn");
    assert!(
        peer.updates()
            .any(|u| u["description"].as_str().is_some_and(|s| s.contains("75%")))
    );
    for input in ["你好", "/test arg"] {
        assert_eq!(peer.prompt("s1", input).await["stopReason"], "end_turn");
        assert_eq!(peer.message(), "你好old");
        assert!(peer.updates().any(|u| u["used"] == 19 && u["size"] == 4096));
    }
    peer.prompt("s1", "/compact").await;
    assert!(peer.updates().any(|u| u["status"] == "completed"));
    let params = json!({"sessionId":"s1","cwd":peer.root.path(),"mcpServers":[]});
    let fork = peer.call("session/fork", params.clone()).await;
    assert_ne!(fork["sessionId"], first["sessionId"]);
    peer.call("session/close", json!({"sessionId":"s1"})).await;
    peer.call("session/load", params).await;
    assert!(peer.updates().any(|u| u["content"]["text"] == "历史"));
    peer.call("session/delete", json!({"sessionId":"s1"})).await;
    peer.call("logout", json!({})).await;
    peer.finish().await;
}

#[tokio::test]
async fn task_routes_child_output_and_replays_it_without_ending_the_parent() {
    let mut peer = Peer::start(false, false);
    peer.initialize().await;
    peer.new_session().await;
    assert_eq!(
        peer.prompt("s1", "delegate").await["stopReason"],
        "end_turn"
    );
    for replay in [false, true] {
        if replay {
            peer.call("session/close", json!({"sessionId":"s1"})).await;
            peer.call(
                "session/load",
                json!({"sessionId":"s1","cwd":peer.root.path(),"mcpServers":[]}),
            )
            .await;
        }
        let mut announced = false;
        let mut read = false;
        let mut parent = String::new();
        let mut child = String::new();
        let mut state = Value::Null;
        for frame in &peer.notifications {
            let u = &frame["update"];
            if frame["sessionId"] == "ses_child" {
                assert!(announced);
                read |= u["toolCallId"] == "read" && u["rawOutput"] == "标记";
                if u["sessionUpdate"] == "agent_message_chunk" {
                    child.push_str(u["content"]["text"].as_str().unwrap());
                }
            } else {
                assert_eq!(frame["sessionId"], "s1");
                if u["sessionUpdate"] == "subagent_update" {
                    assert_eq!(u["sessionId"], "ses_child");
                    if !announced {
                        assert_eq!(u["title"], "查找标记");
                        assert_eq!(u["description"], "读取文件");
                        assert_eq!(u["_meta"]["codexly.dev/parentToolCallId"], "delegate");
                        if !replay {
                            assert_eq!(u["state"]["state"], "running");
                        }
                        announced = true;
                    }
                    state = u["state"].clone();
                }
                if u["sessionUpdate"] == "agent_message_chunk" {
                    parent.push_str(u["content"]["text"].as_str().unwrap());
                }
            }
        }
        assert_eq!(state, json!({"state":"idle","stopReason":"end_turn"}));
        assert!(read);
        assert_eq!(child, "标记");
        assert_eq!(parent, "父回复");
    }
    peer.finish().await;
}

#[tokio::test]
async fn clients_without_subagents_keep_only_the_parent_tool_and_answer() {
    let mut peer = Peer::start(false, false);
    peer.call(
        "initialize",
        json!({"protocolVersion":1,"clientCapabilities":{}}),
    )
    .await;
    peer.new_session().await;
    peer.prompt("s1", "delegate").await;
    assert_eq!(peer.message(), "父回复");
    assert!(
        peer.notifications
            .iter()
            .all(|n| n["sessionId"] == "s1" && n["update"]["sessionUpdate"] != "subagent_update")
    );
    assert!(peer.updates().any(|u| {
        u["rawOutput"]
            .as_str()
            .is_some_and(|s| s.contains("<task_result>"))
    }));
    peer.finish().await;
}

#[tokio::test]
async fn cancellation_during_child_permission_settles_the_delegation() {
    let mut peer = Peer::start(false, false);
    peer.initialize().await;
    peer.new_session().await;
    peer.send(json!({"id":2,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"cancel-child"}]}})).await;
    let ask = peer.next().await;
    assert_eq!(ask["method"], "session/request_permission");
    assert_eq!(ask["params"]["sessionId"], "ses_child");
    peer.send(json!({"method":"session/cancel","params":{"sessionId":"s1"}}))
        .await;
    assert_eq!(peer.next().await["method"], "$/cancel_request");
    assert_eq!(peer.next().await["result"]["stopReason"], "cancelled");
    assert!(
        peer.updates()
            .any(|u| u["sessionId"] == "ses_child" && u["state"]["stopReason"] == "cancelled")
    );
    peer.finish().await;
}

#[tokio::test]
async fn steering_requires_a_running_turn_and_a_matching_native_receipt() {
    let mut peer = Peer::start(false, false);
    let init = peer.initialize().await;
    assert_eq!(init["_meta"]["steering"]["supported"], true);
    peer.new_session().await;
    let steer = |id: &str, text: &str| {
        json!({
            "sessionId":id, "_meta":{"steering":{"idleBehavior":"promptRequired"}},
            "prompt":[{"type":"text","text":text},{"type":"image","mimeType":"image/png","data":"eA=="}]
        })
    };
    let idle = json!({"outcome":"promptRequired","reason":"noRunningTurn"});
    let method = "_session/steering";
    assert_eq!(peer.call(method, steer("s1", "引导")).await, idle);
    peer.send(json!({"id":2,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"steer"}]}})).await;
    let ask = peer.next().await;
    assert_eq!(ask["method"], "session/request_permission");
    assert!(
        peer.updates()
            .any(|u| u["sessionUpdate"] == "user_message_chunk" && u["messageId"] == "u1")
    );
    assert_eq!(peer.call(method, steer("other", "引导")).await, idle);
    peer.send(json!({"id":3,"method":method,"params":steer("s1","wrong")}))
        .await;
    assert_eq!(peer.next().await["error"]["code"], -32603);
    assert_eq!(
        peer.call(method, steer("s1", "引导")).await["outcome"],
        "injected"
    );
    peer.send(
        json!({"id":ask["id"],"result":{"outcome":{"outcome":"selected","optionId":"once"}}}),
    )
    .await;
    let done = peer.next().await;
    assert_eq!(done["id"], 2);
    assert_eq!(done["result"]["stopReason"], "end_turn");
    assert_eq!(peer.call(method, steer("s1", "引导")).await, idle);
    // 首发尚在启动时即可请求引导。原生终态抢先到达，写入结果未知不能被当成空闲拒绝。
    peer.send(json!({"id":4,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"busy"}]}})).await;
    peer.send(json!({"id":5,"method":method,"params":steer("s1","late")}))
        .await;
    let mut replies = [peer.next().await, peer.next().await];
    replies.sort_by_key(|r| r["id"].as_u64());
    assert_eq!(replies[0]["result"]["stopReason"], "end_turn");
    assert_eq!(replies[1]["error"]["code"], -32603);
    assert_eq!(peer.prompt("s1", "model").await["stopReason"], "end_turn");
    peer.finish().await;
}

#[tokio::test]
async fn interaction_and_cancellation_do_not_block_dispatch() {
    let mut peer = Peer::start(false, false);
    peer.initialize().await;
    peer.new_session().await;
    let prompt = |input: &str| json!({"id":2,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":input}]}});
    peer.send(prompt("question")).await;
    let form = peer.next().await;
    assert_eq!(form["method"], "elicitation/create");
    serde_json::from_value::<CreateElicitationRequest>(form["params"].clone()).unwrap();
    peer.send(json!({"id":form["id"],"result":{"action":"accept","content":{"question_0":"A"}}}))
        .await;
    assert_eq!(peer.next().await["result"]["stopReason"], "end_turn");
    assert!(
        peer.updates()
            .any(|u| u["title"] == r#"{"answers":[["A"]]}"#)
    );

    peer.send(prompt("permission")).await;
    let ask = peer.next().await;
    assert_eq!(ask["method"], "session/request_permission");
    serde_json::from_value::<RequestPermissionRequest>(ask["params"].clone()).unwrap();
    peer.send(
        json!({"id":ask["id"],"result":{"outcome":{"outcome":"selected","optionId":"always"}}}),
    )
    .await;
    assert_eq!(peer.next().await["result"]["stopReason"], "end_turn");
    assert!(
        peer.updates()
            .any(|u| u["title"] == r#"{"reply":"reject"}"#)
    );
    peer.send(prompt("hold")).await;
    let ask = peer.next().await;
    assert_eq!(ask["method"], "session/request_permission");
    peer.send(json!({"method":"session/cancel","params":{"sessionId":"s1"}}))
        .await;
    let cancel = peer.next().await;
    assert_eq!(cancel["method"], "$/cancel_request", "{cancel}");
    assert_eq!(peer.next().await["result"]["stopReason"], "cancelled");
    peer.send(prompt("permission")).await;
    assert_eq!(peer.next().await["method"], "session/request_permission");
    peer.send(json!({"id":3,"method":"session/set_config_option","params":{"sessionId":"s1","configId":"approval_policy","value":"auto"}})).await;
    for _ in 0..3 {
        let frame = peer.next().await;
        if frame["id"] == 2 {
            assert_eq!(frame["result"]["stopReason"], "end_turn");
        } else if frame["id"] == 3 {
            assert!(frame["result"]["configOptions"].is_array(), "{frame}");
        } else {
            assert_eq!(frame["method"], "$/cancel_request");
        }
    }
    assert!(peer.updates().any(|u| u["title"] == r#"{"reply":"once"}"#));
    peer.call("session/close", json!({"sessionId":"s1"})).await;
    let resumed = peer
        .call(
            "session/resume",
            json!({"sessionId":"s1","cwd":peer.root.path()}),
        )
        .await;
    assert_eq!(resumed["configOptions"][2]["currentValue"], "auto");
    peer.finish().await;
}

#[tokio::test]
async fn model_refresh_keeps_old_session_and_native_errors() {
    let mut peer = Peer::start(false, false);
    peer.initialize().await;
    peer.new_session().await;
    peer.new_session().await;
    for source in ["http", "sse"] {
        peer.send(json!({"id":3,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":source}]}})).await;
        assert_eq!(peer.next().await["error"]["message"], "请升级");
        assert!(
            peer.updates()
                .any(|u| u["title"] == "请升级" && u["severity"] == "error")
        );
    }
    peer.prompt("s1", "refresh").await;
    let options = peer
        .call("_codefree/refreshModel", json!({"id":"s2","model":"p/new"}))
        .await;
    assert_eq!(options[0]["currentValue"], "p/old");
    peer.call(
        "session/set_config_option",
        json!({"sessionId":"s2","configId":"model","value":"p/new"}),
    )
    .await;
    peer.prompt("s2", "model").await;
    assert_eq!(peer.message(), "你好new");
    peer.prompt("s1", "model").await;
    assert_eq!(peer.message(), "你好old");
    peer.finish().await;
}

#[tokio::test]
#[ignore = "使用本机已登录的 CodeFree O，会消耗模型额度"]
async fn live_codefree_session() {
    let mut peer = Peer::start(false, true);
    assert_eq!(
        peer.initialize().await["_meta"]["codexly.dev/signedIn"],
        true
    );
    let first = peer.new_session().await;
    let id = first["sessionId"].as_str().unwrap();
    if let Ok(model) = std::env::var("CODEXLY_CODEFREE_TEST_MODEL") {
        peer.call(
            "session/set_config_option",
            json!({"sessionId":id,"configId":"model","value":model}),
        )
        .await;
    }
    assert_eq!(
        peer.prompt(id, "只回复 OK。请勿调用工具。").await["stopReason"],
        "end_turn"
    );
    let message = peer.message();
    assert!(message.contains("OK"));
    peer.call("session/close", json!({"sessionId":id})).await;
    let params = json!({"sessionId":id,"cwd":peer.root.path(),"mcpServers":[]});
    peer.call("session/load", params.clone()).await;
    assert_eq!(peer.message(), message);
    let fork = peer.call("session/fork", params).await;
    peer.call("session/delete", json!({"sessionId":fork["sessionId"]}))
        .await;
    peer.call("session/delete", json!({"sessionId":id})).await;
    peer.finish().await;
}

#[tokio::test]
async fn directory_disposal_waits_for_last_user_and_only_blocks_that_directory() {
    let mut peer = Peer::start(false, false);
    peer.initialize().await;
    let a = peer.root.path().to_owned();
    let b = tempfile::tempdir().unwrap();
    let other = json!({"cwd":b.path(),"mcpServers":[]});
    std::fs::write(a.join("pause"), "").unwrap();
    peer.new_session().await;
    peer.new_session().await;
    peer.call("session/new", other.clone()).await;
    peer.call("session/close", json!({"sessionId":"s1"})).await;
    peer.send(json!({"id":2,"method":"session/prompt","params":{"sessionId":"s2","prompt":[{"type":"text","text":"hold"}]}})).await;
    assert_eq!(peer.next().await["method"], "session/request_permission");
    peer.call("session/close", json!({"sessionId":"s2"})).await;
    // 已关闭的会话仍在等待工具审批。另一个目录释放最后一个会话后立即重新打开。
    peer.call("session/close", json!({"sessionId":"s3"})).await;
    peer.call("session/new", other.clone()).await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(!a.join("disposing").exists());
    assert!(!b.path().join("disposing").exists());
    peer.send(json!({"method":"session/cancel","params":{"sessionId":"s2"}}))
        .await;
    assert_eq!(peer.next().await["method"], "$/cancel_request");
    assert_eq!(peer.next().await["result"]["stopReason"], "cancelled");
    timeout(Duration::from_secs(5), async {
        while !a.join("disposing").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("空闲目录未释放");
    peer.send(json!({"id":3,"method":"session/new","params":{"cwd":a,"mcpServers":[]}}))
        .await;
    let sibling = timeout(Duration::from_secs(2), peer.call("session/new", other))
        .await
        .unwrap();
    assert_eq!(sibling["configOptions"][1]["currentValue"], "build");
    std::fs::write(a.join("continue"), "").unwrap();
    let reopened = peer.next().await;
    assert_eq!(reopened["id"], 3);
    assert_eq!(
        reopened["result"]["configOptions"][1]["currentValue"],
        "updated"
    );
    peer.finish().await;
}

#[tokio::test]
async fn private_mcp_and_directory_ownership_are_scoped_to_each_session() {
    let mut peer = Peer::start(false, false);
    peer.initialize().await;
    let extra = tempfile::tempdir().unwrap();
    let private=peer.call("session/new",json!({"cwd":peer.root.path(),"additionalDirectories":[extra.path()],
        "mcpServers":[
            {"name":"local","command":"node","args":["service"],"env":[{"name":"KEY","value":"value"}]},
            {"name":"remote","type":"http","url":"https://example.invalid","headers":[{"name":"Accept","value":"test"}]}
        ]})).await;
    assert_eq!(private["sessionId"], "local-remote");
    assert_eq!(peer.new_session().await["sessionId"], "s1");
    peer.send(json!({"id":2,"method":"session/resume","params":{"sessionId":"s1","cwd":extra.path(),"mcpServers":[]}})).await;
    assert_eq!(
        peer.next().await["error"]["message"],
        "CodeFree O 会话不属于请求的工作目录"
    );
    let port = peer.root.path().join("mcp-port");
    timeout(Duration::from_secs(3), async {
        while !port.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let port = std::fs::read_to_string(port)
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    peer.call("session/close", json!({"sessionId":"local-remote"}))
        .await;
    let mut byte = [0u8];
    let closed = timeout(
        Duration::from_secs(3),
        tokio::io::AsyncReadExt::read(&mut socket, &mut byte),
    )
    .await
    .expect("命令目录请求延迟了私有 MCP 进程的回收");
    assert!(!matches!(closed, Ok(1)));
    peer.prompt("s1", "model").await;
    assert_eq!(peer.message(), "你好old");
    peer.finish().await;
}
