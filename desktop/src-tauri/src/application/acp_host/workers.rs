use super::{
    snapshot_response,
    transport::{Routed, Transport},
};
use crate::{application::state::AppState, infrastructure::local_catalog::LocalCatalog};
use serde_json::json;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::mpsc,
};

pub(super) async fn catalog_loop(
    receiver: mpsc::Receiver<Routed>,
    catalog: LocalCatalog,
    transport: Arc<Transport>,
) {
    codexly_service::acp_transport::catalog_loop(receiver, catalog, transport.core.clone()).await;
}

pub(super) async fn event_loop(
    mut receiver: mpsc::Receiver<Routed>,
    app: AppHandle,
    transport: Arc<Transport>,
) {
    while let Some(mut frame) = receiver.recv().await {
        let message = &mut frame.message;
        if let Some(project) = message["snapshotProjectId"].as_str().map(str::to_owned) {
            let result = message["result"].take();
            message["result"] = snapshot_response(&app.state::<AppState>(), &project, result).await;
            transport.respond(message.take());
        } else {
            let event = message["event"].take();
            // 本地存储终止也结束前端运行态，但不伪造已入历史的完成事件。
            let completed = if event["type"] == "turn.completed"
                || (event["type"] == "provider.error"
                    && event["payload"]["willRetry"].as_bool() == Some(false))
            {
                event["taskId"]
                    .as_str()
                    .zip(event["turnId"].as_str())
                    .map(|(task, turn)| (task.to_owned(), turn.to_owned()))
            } else {
                None
            };
            app.state::<AppState>()
                .publish_acp_event(Some(&app), event, || {
                    if let Some((task, turn)) = completed {
                        let mut active = transport
                            .active_turns
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        if active
                            .get(&task)
                            .is_some_and(|(_, active_turn, _)| *active_turn == turn)
                        {
                            active.remove(&task);
                        }
                    }
                })
                .await;
        }
        // permit 随整帧处理结束才释放，因此正在处理的慢事件也计入总字节预算。
    }
}

pub(super) async fn recover_host_exit(
    state: &AppState,
    catalog: LocalCatalog,
    transport: &Transport,
) {
    // 和 Web Owner 共用持锁恢复。先处理目录中尚未发出 turn.started 的任务，再让对端重读快照。
    if let Err(error) = transport.link.recover_host_exit(catalog).await {
        crate::infrastructure::diagnostics::record_error("acp_host_catalog_recovery_failed", error);
    }
    // 本地投影保留失败原因，只有事件交付受超时限制，SQLite 恢复必须等到结束。
    if tokio::time::timeout(
        std::time::Duration::from_secs(3),
        fail_active_turns(state, transport),
    )
    .await
    .is_err()
    {
        crate::infrastructure::diagnostics::record_error(
            "acp_host_failure_cleanup_timed_out",
            "failure projection timed out",
        );
    }
}

async fn fail_active_turns(state: &AppState, transport: &Transport) {
    let active = std::mem::take(
        &mut *transport
            .active_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner()),
    );
    for (task, (project, turn, engine)) in &active {
        crate::infrastructure::diagnostics::record(
            crate::infrastructure::diagnostics::DiagnosticLevel::Error,
            "acp_host_turn_interrupted",
            None,
            [
                ("projectId".to_owned(), json!(project)),
                ("taskId".to_owned(), json!(task)),
                ("turnId".to_owned(), json!(turn)),
                ("provider".to_owned(), json!(engine)),
            ]
            .into(),
        );
        state.publish_acp_event(None,
            json!({"type":"provider.error","provider":engine,"taskId":task,"turnId":turn,"payload":{"message":"Agent host connection closed","willRetry":false}}), || {}).await;
    }
}

pub(super) type StderrTail = Arc<Mutex<VecDeque<String>>>;

// stderr 可能包含任意模型正文或认证数据。只保留固定错误分类和字节数，绝不留存原文。
fn diagnostic_code(bytes: &[u8]) -> &'static str {
    for (pattern, code) in [
        (b"EPIPE".as_slice(), "EPIPE"),
        (b"ENOENT", "ENOENT"),
        (b"EACCES", "EACCES"),
        (b"ETIMEDOUT", "ETIMEDOUT"),
        (b"SyntaxError", "SyntaxError"),
        (b"TypeError", "TypeError"),
        (b"ReferenceError", "ReferenceError"),
        (b"ACP_HOST_START_FAILED", "ACP_HOST_START_FAILED"),
        (b"ACP_HOST_STDIN_FAILED", "ACP_HOST_STDIN_FAILED"),
        (b"ACP_HOST_TRUNCATED_INPUT", "ACP_HOST_TRUNCATED_INPUT"),
        (b"ACP_HOST_CATALOG_TIMEOUT", "ACP_HOST_CATALOG_TIMEOUT"),
        (b"ACP_HOST_CLEANUP_FAILED", "ACP_HOST_CLEANUP_FAILED"),
        (
            b"ACP_HOST_TRANSPORT_STDOUT_DRAIN_TIMED_OUT",
            "stdout_drain_timeout",
        ),
        (
            b"ACP_HOST_TRANSPORT_STDOUT_QUEUE_BUDGET_EXCEEDED",
            "stdout_queue_budget",
        ),
        (
            b"ACP_HOST_TRANSPORT_STDOUT_WRITE_FAILED",
            "stdout_write_failed",
        ),
        (b"ACP_HOST_TRANSPORT_STDOUT_CLOSED", "stdout_closed"),
        (
            b"ACP_HOST_TRANSPORT_BACKGROUND_WORKER_CLOSED",
            "background_worker_closed",
        ),
        (
            b"ACP_HOST_TRANSPORT_STDOUT_FRAME_ENCODING_FAILED",
            "stdout_encoding_failed",
        ),
        (
            b"ACP_HOST_TRANSPORT_INPUT_FRAME_BUDGET_EXCEEDED",
            "stdin_frame_budget",
        ),
        (
            b"ACP_HOST_TRANSPORT_INVALID_INPUT_FRAME",
            "stdin_invalid_frame",
        ),
        (
            b"ACP_HOST_TRANSPORT_STORAGE_LOCK_RESPONSE_TIMEOUT",
            "storage_lock_timeout",
        ),
        (
            b"ACP_HOST_TRANSPORT_RESPONSE_DISPATCH_FAILED",
            "response_dispatch_failed",
        ),
        (b"ACP_QUEUE_DISPATCH_FAILED", "ACP_QUEUE_DISPATCH_FAILED"),
        (b"ACP_TASK_RELEASE_FAILED", "ACP_TASK_RELEASE_FAILED"),
    ] {
        if bytes.windows(pattern.len()).any(|part| part == pattern) {
            return code;
        }
    }
    "redacted_stderr"
}

pub(super) async fn stderr_loop<R: AsyncRead + Unpin>(mut reader: R, tail: StderrTail) {
    let mut buffer = [0u8; 2048];
    loop {
        let count = match reader.read(&mut buffer).await {
            Ok(count) => count,
            Err(error) => {
                crate::infrastructure::diagnostics::record_error(
                    "acp_host_stderr_read_failed",
                    error.kind(),
                );
                return;
            }
        };
        if count == 0 {
            return;
        }
        let code = diagnostic_code(&buffer[..count]);
        let mut tail = tail.lock().unwrap_or_else(|e| e.into_inner());
        if tail.len() == 16 {
            tail.pop_front();
        }
        tail.push_back(format!("{code} ({count} bytes)"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codexly_service::acp_link::AcpLink;
    use std::time::Duration;

    #[tokio::test]
    async fn desktop_owner_exit_should_recover_catalog_and_resync_peer() {
        let root = tempfile::tempdir().unwrap();
        let owner = Arc::new(AcpLink::default());
        let owner_job = owner
            .start(
                root.path(),
                |_| async { Ok(()) },
                |_| async { serde_json::Value::Null },
            )
            .await
            .unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        let resync = Arc::new(tokio::sync::Notify::new());
        let peer = Arc::new(AcpLink::default());
        let peer_job = peer
            .start(root.path(), |_| async { Ok(()) }, {
                let catalog = catalog.clone();
                let resync = resync.clone();
                move |frame| {
                    let catalog = catalog.clone();
                    let resync = resync.clone();
                    async move {
                        if frame.is_none() {
                            let task = catalog
                                .call("task.read", json!({"id":"before-event"}))
                                .await
                                .unwrap();
                            assert_eq!(task["status"], "idle");
                            resync.notify_one();
                        }
                        serde_json::Value::Null
                    }
                }
            })
            .await
            .unwrap();
        assert!(!peer.is_owner());

        for (id, status) in [
            ("started", "active"),
            ("before-event", "active"),
            ("legacy", "failed"),
        ] {
            catalog.call("task.put", json!({"id":id,"provider":"codex","projectId":null,"title":id,"cwd":root.path(),"sessionId":format!("native-{id}"),"updatedAt":1,"pinned":false,"archived":false,"status":status})).await.unwrap();
        }
        let (transport, _writes) = Transport::with_link(owner.clone());
        transport.active_turns.lock().unwrap().insert(
            "started".into(),
            ("temporary".into(), "turn".into(), "codex".into()),
        );
        let state = AppState::default();
        state.remember_tasks("temporary", ["started"]).await;
        recover_host_exit(&state, catalog.clone(), &transport).await;

        let completed = catalog
            .call("task.list", json!({"projectId":null,"completed":true}))
            .await
            .unwrap();
        for id in ["started", "before-event", "legacy"] {
            assert!(
                completed["data"].as_array().unwrap().iter().any(|task| {
                    task["id"] == id
                        && task["status"] == "idle"
                        && task["sessionId"] == format!("native-{id}")
                }),
                "{id} missing from completed tasks: {completed}"
            );
        }
        tokio::time::timeout(Duration::from_secs(3), resync.notified())
            .await
            .expect("IPC client must resync");
        assert_eq!(state.project_sequence("temporary").await, 1);
        catalog
            .call("task.patch", json!({"id":"before-event","archived":true}))
            .await
            .unwrap();
        assert_eq!(
            catalog
                .call("task.remove", json!({"id":"started"}))
                .await
                .unwrap(),
            true
        );
        assert!(owner.is_owner());
        peer_job.abort();
        let _ = peer_job.await;
        owner_job.abort();
        let _ = owner_job.await;
    }

    #[tokio::test]
    async fn acp_application_catalog_should_support_discovery_generation_and_titles() {
        use super::super::transport::writer_loop;
        use tokio::io::{AsyncBufReadExt, BufReader};
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        catalog.call("task.put", json!({"id":"new","provider":"acp-test","projectId":null,"title":"","cwd":"/workspace","sessionId":null,"updatedAt":1,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
        catalog
            .call("task.patch", json!({"id":"new","sessionId":"native"}))
            .await
            .unwrap();
        let (transport, outbound) = Transport::new();
        let (writer, reader) = tokio::io::duplex(8192);
        let writing = tokio::spawn(writer_loop(writer, outbound, Arc::clone(&transport)));
        let (sender, receiver) = mpsc::channel(1);
        let serving = tokio::spawn(catalog_loop(receiver, catalog, Arc::clone(&transport)));
        let mut lines = BufReader::new(reader).lines();
        for (operation, payload, expected) in [
            (
                "acp.storage.claim",
                json!({"key":"history/t","owner":"one","pid":123,"expectedOwner":null}),
                json!(true),
            ),
            (
                "acp.storage.read",
                json!({"key":"history/t"}),
                json!({"owner":"one","pid":123}),
            ),
            (
                "acp.storage.release",
                json!({"key":"history/t","owner":"one"}),
                json!(true),
            ),
            ("app.preferences.read", json!({}), serde_json::Value::Null),
            // 使用测试 Agent 隔离目录启动时从本机 Codex 索引恢复的后台会话。
            (
                "acp.session.background",
                json!({"engine":"acp-test","sessionId":"helper"}),
                serde_json::Value::Null,
            ),
            // 通过桌面桥接验证历史发现只读取当前引擎的绑定和后台会话。
            ("project.list", serde_json::Value::Null, json!([])),
            (
                "acp.session.bindings",
                json!({"engine":"acp-test","sessionIds":["native","helper","unknown"]}),
                json!({"helper":false,"native":false}),
            ),
            (
                "acp.session.bindings",
                json!({"engine":"acp-other","sessionIds":["native","helper"]}),
                json!({}),
            ),
            (
                "acp.title.claim",
                json!({"id":"new","token":"one","engine":"acp-test","projectId":null}),
                json!(true),
            ),
            (
                "acp.title.finish",
                json!({"id":"new","token":"one","title":"自动标题"}),
                json!("自动标题"),
            ),
        ] {
            sender
                .send(Routed {
                    message: json!({"catalogId":1,"operation":operation,"payload":payload}),
                    _budget: Arc::clone(&transport.inbound_budget)
                        .acquire_owned()
                        .await
                        .unwrap(),
                })
                .await
                .unwrap();
            let line = tokio::time::timeout(Duration::from_secs(3), lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let response: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert!(response["error"].is_null(), "{response}");
            assert_eq!(response["result"], expected);
        }
        drop(sender);
        serving.await.unwrap();
        writing.abort();
    }
    #[tokio::test]
    async fn stderr_should_keep_only_bounded_redacted_error_codes() {
        let tail: StderrTail = Arc::default();
        let bytes = format!(
            "TypeError Bearer secret-value /Users/private/path {}",
            "secret".repeat(20000)
        );
        stderr_loop(bytes.as_bytes(), Arc::clone(&tail)).await;
        let tail = tail.lock().unwrap();
        assert_eq!(tail.len(), 16);
        assert!(
            tail.iter()
                .all(|line| !line.contains("secret") && !line.contains("private"))
        );
        assert_eq!(diagnostic_code(b"EPIPE api_key=secret"), "EPIPE");
        assert_eq!(
            diagnostic_code(b"ACP_HOST_TRANSPORT_BACKGROUND_WORKER_CLOSED\n"),
            "background_worker_closed"
        );
        assert_eq!(
            diagnostic_code(b"ACP_HOST_TRANSPORT_STORAGE_LOCK_RESPONSE_TIMEOUT\n"),
            "storage_lock_timeout"
        );
    }
}
