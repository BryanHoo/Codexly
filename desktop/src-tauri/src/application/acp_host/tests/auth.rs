use super::*;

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
