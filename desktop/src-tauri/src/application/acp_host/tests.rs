mod catalog;

use super::transport::*;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
    time::{Instant, timeout},
};

#[tokio::test]
async fn failed_exit_save_should_keep_plan_requests_and_acp_owner_lock() {
    use crate::application::{
        acp_commands::AcpDesktopRuntime, acp_plan_runtime::AcpPlanRuntime,
        app_lifecycle::shutdown_for_exit, app_storage_runtime::AppStorageRuntime,
    };
    use std::{fs::File, fs::TryLockError};

    let root = tempfile::tempdir().unwrap();
    let storage = AppStorageRuntime::default();
    let plans = AcpPlanRuntime::default();
    let acp = AcpDesktopRuntime::default();
    let link = &acp.host.link;
    let ipc = link
        .start(
            root.path(),
            |_| async { Ok(()) },
            |_| async { serde_json::Value::Null },
        )
        .await
        .unwrap();
    *acp.host.ipc.lock().await = Some(ipc);
    let rival = File::options()
        .read(true)
        .write(true)
        .open(root.path().join(".acp-owner"))
        .unwrap();

    // 用同名目录阻断原子写盘，复用真实的偏好队列和落盘屏障。
    let blocked = root.path().join("app.json");
    std::fs::create_dir(&blocked).unwrap();
    storage
        .enqueue(
            root.path().to_owned(),
            [("codeagent.draft".into(), Some("unsaved".into()))].into(),
        )
        .await
        .unwrap();
    assert!(
        shutdown_for_exit(Some(&storage), &plans, &acp)
            .await
            .is_err()
    );
    assert!(matches!(rival.try_lock(), Err(TryLockError::WouldBlock)));
    assert!(link.is_owner());
    assert!(plans.enter().await.is_ok());

    // 取消后仍可再次退出。重试落盘成功后才关闭调度入口并允许另一进程持锁。
    std::fs::remove_dir(blocked).unwrap();
    shutdown_for_exit(Some(&storage), &plans, &acp)
        .await
        .unwrap();
    assert!(plans.enter().await.is_err());
    assert!(rival.try_lock().is_ok());
    let stored = crate::infrastructure::app_storage::read_preferences(root.path())
        .await
        .unwrap();
    assert_eq!(
        stored.get("codeagent.draft").map(String::as_str),
        Some("unsaved")
    );
}

#[tokio::test]
async fn cancelled_search_should_notify_host_without_closing_conversations() {
    for method in ["search.occurrences", "agent.authenticate"] {
        let (transport, writes) = Transport::new();
        let (writer, reader) = tokio::io::duplex(1024);
        let worker = tokio::spawn(writer_loop(writer, writes, Arc::clone(&transport)));
        let pending = Arc::clone(&transport);
        let request = tokio::spawn(async move {
            pending
                .request_acp(
                    method,
                    None,
                    json!({}),
                    Instant::now() + Duration::from_secs(2),
                )
                .await
        });
        let mut lines = BufReader::new(reader).lines();
        let sent: serde_json::Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        request.abort();
        let _ = request.await;
        let cancel = timeout(Duration::from_secs(1), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&cancel).unwrap()["cancelId"],
            sent["id"]
        );
        assert!(!transport.stopped.is_cancelled());
        worker.abort();
    }
}

fn routes() -> (
    mpsc::Sender<Routed>,
    mpsc::Receiver<Routed>,
    Vec<mpsc::Sender<Routed>>,
    mpsc::Receiver<Routed>,
) {
    let (catalog, catalogs) = mpsc::channel(64);
    let (lane, events) = mpsc::channel(64);
    (catalog, catalogs, vec![lane], events)
}

#[tokio::test]
async fn stopped_stdin_reader_should_not_bypass_total_request_timeout() {
    let (transport, writes) = Transport::new();
    let (writer, _paused_reader) = tokio::io::duplex(64);
    let worker = tokio::spawn(writer_loop(writer, writes, Arc::clone(&transport)));
    let start = Instant::now();
    let result = timeout(
        Duration::from_secs(1),
        transport.request_acp(
            "test",
            None,
            json!({"text":"x".repeat(1024)}),
            start + Duration::from_millis(50),
        ),
    )
    .await;
    assert!(result.unwrap().is_err());
    assert!(transport.stopped.is_cancelled());
    assert!(start.elapsed() < Duration::from_secs(1));
    worker.await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn real_child_with_paused_stdin_should_respect_deadline_and_be_reaped() {
    use std::process::Stdio;
    use tokio::process::Command;
    // exec 避免 shell 留下孤立 sleep；真实 OS 管道容量远小于请求帧。
    let mut child = Command::new("sh")
        .args(["-c", "exec sleep 60"])
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let (transport, writes) = Transport::new();
    let worker = tokio::spawn(writer_loop(
        child.stdin.take().unwrap(),
        writes,
        Arc::clone(&transport),
    ));
    let result = timeout(
        Duration::from_secs(2),
        transport.request_acp(
            "test",
            None,
            json!({"text":"x".repeat(1024 * 1024)}),
            Instant::now() + Duration::from_millis(100),
        ),
    )
    .await;
    assert!(result.unwrap().is_err());
    assert!(transport.stopped.is_cancelled());
    child.kill().await.unwrap();
    assert!(child.try_wait().unwrap().is_some());
    worker.await.unwrap();
}

#[tokio::test]
async fn slow_catalog_and_event_consumer_should_not_block_other_responses() {
    let (transport, writes) = Transport::new();
    let (writer, mut peer) = tokio::io::duplex(4096);
    let writer_task = tokio::spawn(writer_loop(writer, writes, Arc::clone(&transport)));
    let pending = Arc::clone(&transport);
    let request = tokio::spawn(async move {
        pending
            .request_acp(
                "test",
                None,
                json!({}),
                Instant::now() + Duration::from_secs(1),
            )
            .await
    });
    let mut request_bytes = vec![0; 4096];
    let count = peer.read(&mut request_bytes).await.unwrap();
    let id =
        serde_json::from_slice::<serde_json::Value>(&request_bytes[..count]).unwrap()["id"].clone();
    let (catalog, _slow_catalog, lanes, _slow_events) = routes();
    let (reader, mut output) = tokio::io::duplex(4096);
    let reader_task = tokio::spawn(reader_loop(reader, Arc::clone(&transport), catalog, lanes));
    // 不消费两个工作队列，reader 仍须交付独立响应。
    output
        .write_all(
            format!(
                "{}\n{}\n{}\n",
                json!({"catalogId":1,"operation":"task.read","payload":{}}),
                json!({"projectId":"p","event":{"type":"turn.started","taskId":"t","turnId":"r"}}),
                json!({"id":id,"result":"delivered"})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert_eq!(
        timeout(Duration::from_millis(200), request)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        json!("delivered")
    );
    reader_task.abort();
    writer_task.abort();
}

#[tokio::test]
async fn bad_frames_should_atomically_disconnect_and_wake_pending_requests() {
    for frame in [
        b"not json\n".to_vec(),
        b"{}\n".to_vec(),
        b"{\"id\":1}".to_vec(),
        vec![b'x'; MAX_FRAME + 1],
    ] {
        let (transport, writes) = Transport::new();
        let (writer, mut peer) = tokio::io::duplex(4096);
        let writer_task = tokio::spawn(writer_loop(writer, writes, Arc::clone(&transport)));
        let pending = Arc::clone(&transport);
        let request = tokio::spawn(async move {
            pending
                .request_acp(
                    "test",
                    None,
                    json!({}),
                    Instant::now() + Duration::from_secs(2),
                )
                .await
        });
        let mut buf = [0; 4096];
        assert!(peer.read(&mut buf).await.unwrap() > 0);
        let (catalog, _catalogs, lanes, _events) = routes();
        reader_loop(frame.as_slice(), Arc::clone(&transport), catalog, lanes).await;
        assert!(transport.stopped.is_cancelled());
        assert!(
            timeout(Duration::from_millis(200), request)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        assert!(
            transport
                .request_acp(
                    "again",
                    None,
                    json!({}),
                    Instant::now() + Duration::from_secs(1)
                )
                .await
                .is_err()
        );
        writer_task.abort();
    }
}

#[tokio::test]
async fn queued_events_and_snapshots_should_preserve_barriers_and_bound_memory() {
    let (transport, _writes) = Transport::new();
    let (catalog, _catalogs, lanes, mut events) = routes();
    let frames = format!(
        "{}\n{}\n{}\n",
        json!({"projectId":"p","event":{"type":"message.delta"}}),
        json!({"id":1,"snapshotProjectId":"p","result":{}}),
        json!({"projectId":"p","event":{"type":"turn.completed"}})
    );
    reader_loop(frames.as_bytes(), Arc::clone(&transport), catalog, lanes).await;
    assert_eq!(
        events.recv().await.unwrap().message["event"]["type"],
        "message.delta"
    );
    assert_eq!(
        events.recv().await.unwrap().message["snapshotProjectId"],
        "p"
    );
    assert_eq!(
        events.recv().await.unwrap().message["event"]["type"],
        "turn.completed"
    );
    assert_eq!(transport.inbound_budget.available_permits(), QUEUE_BYTES);

    let (transport, _writes) = Transport::new();
    let (catalog, _catalogs, lanes, paused_events) = routes();
    let frame = format!(
        "{}\n",
        json!({"projectId":"p","event":{"type":"message.delta","payload":{"delta":"x".repeat(1024 * 1024)}}})
    );
    reader_loop(
        frame.repeat(20).as_bytes(),
        Arc::clone(&transport),
        catalog,
        lanes,
    )
    .await;
    assert!(transport.stopped.is_cancelled());
    assert_eq!(paused_events.len(), QUEUE_BYTES / frame.len());
    assert_eq!(
        transport.inbound_budget.available_permits(),
        QUEUE_BYTES % frame.len()
    );
}

#[tokio::test]
async fn event_burst_should_resume_after_queue_drains_and_preserve_order() {
    let (transport, _writes) = Transport::new();
    let (catalog, _catalogs, lanes, mut events) = routes();
    let (reader, mut output) = tokio::io::duplex(32 * 1024);
    let worker = tokio::spawn(reader_loop(reader, Arc::clone(&transport), catalog, lanes));
    let capacity = events.max_capacity();
    let count = capacity * 4;
    for index in 0..count {
        let frame = json!({"projectId":"p","event":{"type":"message.delta","index":index}});
        output
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }
    // 等 reader 实际读到第一个溢出帧，再启动消费者，排除调度偶然避开满队列的情况。
    let start = Instant::now();
    while !transport.stopped.is_cancelled() && events.len() < capacity {
        assert!(start.elapsed() < Duration::from_secs(2));
        tokio::task::yield_now().await;
    }
    tokio::task::yield_now().await;
    assert!(!transport.stopped.is_cancelled(), "事件积压不能中止宿主");
    for index in 0..count {
        let frame = timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame.message["event"]["index"], index);
    }
    assert_eq!(transport.inbound_budget.available_permits(), QUEUE_BYTES);
    worker.abort();
}

#[tokio::test]
async fn broken_pipe_should_wake_requests_and_allow_a_fresh_transport() {
    let (transport, writes) = Transport::new();
    let (writer, peer) = tokio::io::duplex(64);
    drop(peer);
    let worker = tokio::spawn(writer_loop(writer, writes, Arc::clone(&transport)));
    assert!(
        transport
            .request_acp(
                "test",
                None,
                json!({}),
                Instant::now() + Duration::from_secs(1)
            )
            .await
            .is_err()
    );
    assert!(transport.stopped.is_cancelled());
    worker.await.unwrap();
    let (fresh, writes) = Transport::new();
    let (writer, mut peer) = tokio::io::duplex(4096);
    let worker = tokio::spawn(writer_loop(writer, writes, Arc::clone(&fresh)));
    let pending = Arc::clone(&fresh);
    let request = tokio::spawn(async move {
        pending
            .request_acp(
                "test",
                None,
                json!({}),
                Instant::now() + Duration::from_secs(1),
            )
            .await
    });
    let mut buf = [0; 4096];
    let size = peer.read(&mut buf).await.unwrap();
    let id = serde_json::from_slice::<serde_json::Value>(&buf[..size]).unwrap()["id"].clone();
    fresh.respond(json!({"id":id,"result":"recovered"}));
    assert_eq!(request.await.unwrap().unwrap(), json!("recovered"));
    worker.abort();
}

#[tokio::test]
async fn deadline_should_include_queue_wait_and_cancelled_requests_should_release_capacity() {
    let (transport, mut writes) = Transport::new();
    for _ in 0..40 {
        let pending = Arc::clone(&transport);
        let request = tokio::spawn(async move {
            pending
                .request_acp(
                    "test",
                    None,
                    json!({}),
                    Instant::now() + Duration::from_secs(1),
                )
                .await
        });
        let queued = timeout(Duration::from_millis(200), writes.recv())
            .await
            .unwrap()
            .unwrap();
        request.abort();
        let _ = request.await;
        drop(queued);
    }
    // writer 无消费者：超时也覆盖实际写入之前的队列等待。
    let result = timeout(
        Duration::from_secs(1),
        transport.request_acp(
            "queued",
            None,
            json!({}),
            Instant::now() + Duration::from_millis(30),
        ),
    )
    .await;
    assert!(result.unwrap().is_err());
    assert!(transport.stopped.is_cancelled());
}

#[test]
fn acp_launch_should_pass_shared_storage_and_runtime_path() {
    use std::{ffi::OsStr, path::PathBuf};
    let paths = crate::infrastructure::acp_runtime::AcpRuntimePaths {
        host: PathBuf::from("/bundle/acp-host"),
    };
    let runtime_path = OsStr::new("/user/node/bin");
    let command = super::host_command(
        paths,
        std::path::Path::new("/private/app"),
        Some(runtime_path),
    );
    assert_eq!(command.as_std().get_program(), "/bundle/acp-host");
    let started = super::app_started_at_ms().to_string();
    assert!(command.as_std().get_envs().any(|(key, value)| {
        key == "CODEXLY_APP_STARTED_AT_MS" && value == Some(OsStr::new(&started))
    }));
    assert!(
        command
            .as_std()
            .get_envs()
            .any(|(key, value)| key == "PATH" && value == Some(runtime_path))
    );
    let args: Vec<_> = command
        .as_std()
        .get_args()
        .map(|arg| arg.to_string_lossy().to_string())
        .collect();
    assert_eq!(
        args,
        [
            std::path::Path::new("/private/app")
                .join("engines/acp")
                .to_string_lossy()
                .into_owned(),
            String::from("/private/app")
        ]
    );
}

#[tokio::test]
async fn acp_auth_timeout_should_cancel_only_its_request() {
    for method in ["agent.authenticate", "settings.write"] {
        let (transport, writes) = Transport::new();
        let (writer, reader) = tokio::io::duplex(4096);
        let worker = tokio::spawn(writer_loop(writer, writes, Arc::clone(&transport)));
        let mut lines = BufReader::new(reader).lines();
        let pending = Arc::clone(&transport);
        let request = tokio::spawn(async move {
            pending
                .request_acp(
                    method,
                    None,
                    json!({"engine":"codex","methodId":"oauth"}),
                    Instant::now() + Duration::from_millis(80),
                )
                .await
        });
        let frame: serde_json::Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert!(request.await.unwrap().is_err());
        assert!(!transport.stopped.is_cancelled());
        if method == "agent.authenticate" {
            let cancelled = timeout(Duration::from_secs(1), lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&cancelled).unwrap()["cancelId"],
                frame["id"]
            );
        } else {
            assert!(
                timeout(Duration::from_millis(20), lines.next_line())
                    .await
                    .is_err()
            );
        }
        transport.fail("test finished");
        worker.abort();
        let _ = worker.await;
    }
}
