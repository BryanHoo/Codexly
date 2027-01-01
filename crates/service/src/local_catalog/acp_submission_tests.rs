// 提交幂等与跨连接竞争测试独立成模块，避免主目录实现混入大段测试逻辑。
use super::*;
#[tokio::test]
async fn acp_submission_should_retry_only_after_explicit_release_and_keep_identity() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(root.path()).unwrap();
    let request = json!({"projectId":"temporary","taskId":"t","key":"retry","fingerprint":"first"});
    assert_eq!(
        store
            .call("acp.submission.read", request.clone())
            .await
            .unwrap()["status"],
        "available"
    );
    store
        .call("acp.submission.begin", request.clone())
        .await
        .unwrap();
    store
        .call("acp.submission.retry", request.clone())
        .await
        .unwrap();
    let mut changed_retry = request.clone();
    changed_retry["fingerprint"] = json!("different-input");
    assert_eq!(
        store
            .call("acp.submission.read", changed_retry)
            .await
            .unwrap()["status"],
        "conflict"
    );
    assert_eq!(
        store
            .call("acp.submission.begin", request.clone())
            .await
            .unwrap()["status"],
        "reserved"
    );
    let mut changed = request.clone();
    changed["taskId"] = json!("other");
    assert_eq!(
        store.call("acp.submission.retry", changed).await.unwrap()["status"],
        "conflict"
    );
    assert_eq!(
        store.call("acp.submission.read", request).await.unwrap()["status"],
        "unknown"
    );
}

#[tokio::test]
async fn acp_submission_should_reserve_once_across_sqlite_connections() {
    let root = tempfile::tempdir().unwrap();
    LocalCatalog::at(root.path())
        .unwrap()
        .call("task.read", json!({"id":"initialise"}))
        .await
        .unwrap();
    let gate = Arc::new(std::sync::Barrier::new(2));
    let workers: Vec<_> = (0..2).map(|_| {
        let path = root.path().join(crate::app_data_migration::DATABASE);
        let gate = Arc::clone(&gate);
        std::thread::spawn(move || {
            let mut db = Connection::open(path).unwrap();
            db.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
            gate.wait();
            super::acp_submissions::execute(&mut db,"acp.submission.begin",&json!({"projectId":"temporary","taskId":"t","key":"once","fingerprint":"same"})).unwrap()["status"].as_str().unwrap().to_owned()
        })
    }).collect();
    let mut outcomes: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    outcomes.sort();
    assert_eq!(outcomes, vec!["reserved", "unknown"]);
}

#[tokio::test]
async fn acp_submission_should_preserve_unknown_and_completed_results_across_reopen() {
    let root = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(root.path()).unwrap();
    let request = json!({"projectId":"temporary","taskId":"t","key":"once","fingerprint":"first"});
    let first = store
        .call("acp.submission.begin", request.clone())
        .await
        .unwrap();
    assert_eq!(first["status"], "reserved");
    drop(store);
    let store = LocalCatalog::at(root.path()).unwrap();
    assert_eq!(
        store
            .call("acp.submission.begin", request.clone())
            .await
            .unwrap()["status"],
        "unknown"
    );
    let mut conflict = request.clone();
    conflict["fingerprint"] = json!("changed");
    assert_eq!(
        store.call("acp.submission.begin", conflict).await.unwrap()["status"],
        "conflict"
    );
    let mut completed = request.clone();
    completed["result"] = json!({"id":"turn-one"});
    store
        .call("acp.submission.complete", completed)
        .await
        .unwrap();
    drop(store);
    let store = LocalCatalog::at(root.path()).unwrap();
    let replay = store.call("acp.submission.begin", request).await.unwrap();
    assert_eq!(
        replay,
        json!({"status":"completed","result":{"id":"turn-one"}})
    );
}

#[tokio::test]
async fn legacy_turn_should_reserve_and_change_settings_together_only_once() {
    let root = tempfile::tempdir().unwrap();
    let _owner = crate::app_data_migration::prepare(root.path(), &[]).unwrap();
    let store = LocalCatalog::at(root.path()).unwrap();
    let call = |op, params| store.call(op, params);
    call(
        "project.put",
        json!({"id":"p","name":"项目","path":"/work","createdAt":"2026-10-15T00:00:00Z"}),
    )
    .await
    .unwrap();
    call(
        "task.put",
        json!({"id":"t","projectId":"p","provider":"codex","title":"t","cwd":"/work",
        "updatedAt":1,"pinned":false,"archived":false,"status":"active"}),
    )
    .await
    .unwrap();
    let options = json!({"approvalPolicy":"on-request","approvalsReviewer":"user","reasoningEffort":"","model":"original","sandboxMode":"read-only"});
    let turn = json!({"projectId":"p","taskId":"t","key":"k","fingerprint":"with-options","previousTurnFingerprint":"plain","turnOptions":options});
    // 活跃回合不允许用新设置占用发送权，拒绝后不应留下未决回执。
    assert!(matches!(
        call("acp.submission.begin", turn.clone()).await,
        Err(CatalogError::TaskRunning)
    ));
    assert_eq!(
        call("acp.submission.read", turn.clone()).await.unwrap()["status"],
        "available"
    );
    call("task.patch", json!({"id":"t","status":"idle"}))
        .await
        .unwrap();
    assert_eq!(
        call("acp.submission.begin", turn.clone()).await.unwrap()["status"],
        "reserved"
    );
    call("acp.submission.retry", turn.clone()).await.unwrap();
    let mut edit = json!({"projectId":"p","taskId":"t","task":options});
    edit["task"]["model"] = json!("another-client");
    call("settings.write", edit.clone()).await.unwrap();
    assert_eq!(
        call("acp.submission.begin", turn.clone()).await.unwrap()["status"],
        "reserved"
    );

    // 旧版已交付的回执仍可读取。升级旧指纹不能再执行一次同轮设置。
    let mut old = json!({"projectId":"p","taskId":"t","key":"old","fingerprint":"plain"});
    call("acp.submission.begin", old.clone()).await.unwrap();
    old["result"] = json!({"id":"accepted"});
    call("acp.submission.complete", old).await.unwrap();
    let mut replay = turn;
    replay["key"] = json!("old");
    assert_eq!(
        call("acp.submission.begin", replay).await.unwrap()["result"]["id"],
        "accepted"
    );
    assert_eq!(
        call("settings.read", edit).await.unwrap()["task"]["model"],
        "another-client"
    );
}
