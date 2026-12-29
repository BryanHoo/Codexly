use super::*;
use serde_json::json;

fn seed(path: &Path, project: &str, task: &str, provider: &str) -> Connection {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let db = Connection::open(path).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
        .unwrap();
    let schema: Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/src/local-catalog-schema.json"
    ))
    .unwrap();
    db.execute_batch(schema["sql"].as_str().unwrap()).unwrap();
    db.execute(
        "INSERT INTO managed_projects VALUES (?,?,'/workspace','2026-01-01',0)",
        [project, project],
    )
    .unwrap();
    db.execute(
        "INSERT INTO managed_tasks VALUES (?,?,?,'/workspace',?,?,1,0,0,'idle')",
        [task, project, task, provider, task],
    )
    .unwrap();
    db
}

#[test]
fn migrates_both_wal_sources_and_does_not_resurrect_deleted_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let web = dir.path().join("web");
    let desktop = dir.path().join("desktop");
    let root = dir.path().join(".codexly");
    let _web = seed(
        &web.join("state.sqlite3"),
        "web-project",
        "web-task",
        "codex",
    );
    let _desktop = seed(
        &desktop.join("catalog.sqlite3"),
        "desktop-project",
        "desktop-task",
        "acp-fixture",
    );
    fs::write(desktop.join("app.json"), "preferences").unwrap();
    fs::create_dir_all(desktop.join("attachments/desktop-project")).unwrap();
    fs::write(
        desktop.join("attachments/desktop-project/image.png"),
        "image",
    )
    .unwrap();
    fs::write(
        desktop.join("agent-settings.json"),
        r#"{"version":1,"global":{},"projects":{"desktop-project":{"model":"desktop-model"}}}"#,
    )
    .unwrap();
    prepare(&root, &[web.clone(), desktop.clone()]).unwrap();
    assert_eq!(
        fs::read_to_string(root.join("attachments/web-project/image.png")).unwrap(),
        "image"
    );
    let settings: Value =
        serde_json::from_slice(&fs::read(root.join("agent-settings.json")).unwrap()).unwrap();
    assert_eq!(
        settings["projects"]["web-project"]["model"],
        "desktop-model"
    );
    let catalog = crate::local_catalog::LocalCatalog::at(&root).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let page = catalog.call("task.bindings", Value::Null).await.unwrap();
        assert_eq!(page.as_array().unwrap().len(), 2);
        let task = catalog
            .call("task.read", json!({"id":"desktop-task"}))
            .await
            .unwrap();
        assert_eq!(task["projectId"], "web-project");
        catalog
            .call("task.remove", json!({"id":"desktop-task"}))
            .await
            .unwrap();
    });
    prepare(&root, &[web, desktop]).unwrap();
    runtime.block_on(async {
        assert!(
            catalog
                .call("task.read", json!({"id":"desktop-task"}))
                .await
                .unwrap()
                .is_null()
        );
    });
    assert_eq!(
        fs::read_to_string(root.join("app.json")).unwrap(),
        "preferences"
    );
}

#[test]
fn merged_project_remaps_only_its_copied_desktop_queue() {
    use sha2::{Digest, Sha256};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("新版");
    let desktop = dir.path().join("旧 桌面");
    let _web = seed(&root.join("state.sqlite3"), "web", "web-task", "codex");
    let db = seed(
        &desktop.join("catalog.sqlite3"),
        "old",
        "draft",
        "acp-fixture",
    );
    db.execute_batch(
        "INSERT INTO managed_tasks VALUES
         ('edited','old','edited','/workspace','acp-fixture','edited',1,0,0,'idle'),
         ('web-task','old','shared','/workspace','codex','web-task',1,0,0,'idle')",
    )
    .unwrap();
    let queue = |base: &Path, task: &str| {
        let parent = base.join("engines/acp/queues");
        fs::create_dir_all(&parent).unwrap();
        parent.join(crate::encoding::encode_lower_hex(Sha256::digest(
            task.as_bytes(),
        )))
    };
    let record = |task: &str, project: &str, text: &str| {
        json!([{"taskId":task,"projectId":project,"id":"q","clientUserMessageId":"msg",
            "status":"editing","input":{"type":"prompt","text":text,"skills":[],"attachments":[]}}])
        .to_string()
    };
    for task in ["draft", "edited", "web-task"] {
        fs::write(queue(&desktop, task), record(task, "old", "原文")).unwrap();
    }
    let edited = record("edited", "web", "修改后");
    fs::write(queue(&root, "edited"), &edited).unwrap();
    for _ in 0..2 {
        prepare(&root, std::slice::from_ref(&desktop)).unwrap();
        for task in ["draft", "web-task"] {
            assert_eq!(
                fs::read_to_string(queue(&root, task)).unwrap(),
                record(task, "web", "原文")
            );
            assert_eq!(
                fs::read_to_string(queue(&desktop, task)).unwrap(),
                record(task, "old", "原文")
            );
        }
        assert_eq!(fs::read_to_string(queue(&root, "edited")).unwrap(), edited);
    }
}

#[test]
fn first_launch_waits_for_a_writer_before_enabling_wal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(DATABASE);
    let writer = Connection::open(&path).unwrap();
    writer
        .execute_batch(
            "CREATE TABLE probe (id INTEGER); BEGIN IMMEDIATE; INSERT INTO probe VALUES (1);",
        )
        .unwrap();
    std::thread::scope(|scope| {
        let (sent, received) = std::sync::mpsc::channel();
        let root = dir.path();
        scope.spawn(move || sent.send(prepare(root, &[])).unwrap());
        let early = received.recv_timeout(Duration::from_millis(100));
        writer.execute_batch("COMMIT").unwrap();
        assert!(
            matches!(early, Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
            "migration must wait for the writer: {early:?}"
        );
        received
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap();
    });
    assert_eq!(
        writer
            .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn concurrent_first_launches_publish_one_database_without_losing_commits() {
    let dir = tempfile::tempdir().unwrap();
    let web = dir.path().join("web");
    let root = dir.path().join(".codexly");
    let _web = seed(&web.join("state.sqlite3"), "p", "t", "codex");
    std::thread::scope(|scope| {
        let one = scope.spawn(|| prepare(&root, std::slice::from_ref(&web)));
        let two = scope.spawn(|| prepare(&root, std::slice::from_ref(&web)));
        one.join().unwrap().unwrap();
        two.join().unwrap().unwrap();
    });
    let db = Connection::open(root.join(DATABASE)).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM managed_tasks", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn startup_keeps_the_original_task_when_an_empty_project_uses_an_extended_path() {
    let dir = tempfile::tempdir().unwrap();
    let db = seed(&dir.path().join(DATABASE), "original", "task", "codex");
    db.execute_batch(
        r"UPDATE managed_projects SET path='D:\work-document';
          INSERT INTO managed_projects VALUES ('duplicate','duplicate','\\?\D:\work-document','2026-12-21',1);",
    )
    .unwrap();

    prepare(dir.path(), &[]).unwrap();
    let path: String = db
        .query_row(
            "SELECT p.path FROM managed_tasks t JOIN managed_projects p ON p.id=t.project_id
             WHERE t.id='task' AND p.id='original'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(path, r"D:\work-document");
}

#[test]
fn upgrade_snapshots_committed_wal_once_and_keeps_old_database_writable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let old = seed(&root.join("state.sqlite3"), "p", "t", "codex");
    let owner = fs::File::create(root.join(".acp-owner")).unwrap();
    owner.try_lock().unwrap();
    assert!(prepare(root, &[]).is_err());
    assert!(!root.join(DATABASE).exists());
    owner.unlock().unwrap();
    old.execute_batch("BEGIN IMMEDIATE; UPDATE managed_tasks SET title='later';")
        .unwrap();
    let web = prepare(root, &[]).unwrap();
    let desktop = prepare(root, &[]).unwrap();
    assert!(matches!(
        owner.try_lock(),
        Err(fs::TryLockError::WouldBlock)
    ));
    drop(web);
    assert!(matches!(
        owner.try_lock(),
        Err(fs::TryLockError::WouldBlock)
    ));
    drop(desktop);
    owner.try_lock().unwrap();
    owner.unlock().unwrap();
    old.execute_batch("COMMIT").unwrap();
    let new = Connection::open(root.join(DATABASE)).unwrap();
    let title = |db: &Connection| {
        db.query_row("SELECT title FROM managed_tasks WHERE id='t'", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap()
    };
    assert_eq!(title(&new), "t");
    new.execute_batch("UPDATE managed_tasks SET title='new';")
        .unwrap();
    prepare(root, &[]).unwrap();
    assert_eq!(title(&old), "later");
    assert_eq!(title(&new), "new");
    assert!(!old.table_exists(None, "app_storage_migrations").unwrap());
}

#[test]
fn migration_refuses_future_schema_and_aliased_target() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.join("state.sqlite3");
    let target = root.join(DATABASE);
    let old = seed(&path, "p", "t", "codex");
    old.execute_batch("CREATE TABLE schema_migrations(version INTEGER); INSERT INTO schema_migrations VALUES (36);").unwrap();
    assert!(prepare(root, &[]).is_err());
    assert!(!target.exists());
    old.execute_batch("DROP TABLE schema_migrations").unwrap();
    fs::hard_link(&path, &target).unwrap();
    assert!(prepare(root, &[]).is_err());
    assert!(!old.table_exists(None, "app_storage_migrations").unwrap());
    fs::remove_file(target).unwrap();
    prepare(root, &[]).unwrap();
    assert!(!old.table_exists(None, "app_storage_migrations").unwrap());
}

#[test]
fn corrupt_legacy_database_is_never_replaced_by_an_empty_catalog() {
    let dir = tempfile::tempdir().unwrap();
    let old = dir.path().join("state.sqlite3");
    fs::write(&old, b"not a SQLite database").unwrap();
    assert!(prepare(dir.path(), &[]).is_err());
    assert!(!dir.path().join(DATABASE).exists());
    assert_eq!(fs::read(old).unwrap(), b"not a SQLite database");
}

#[test]
fn completed_version_cannot_hide_broken_queue_or_projection() {
    for damage in [
        "DROP TABLE task_queue",
        "DROP TRIGGER shared_project_delete",
    ] {
        let root = tempfile::tempdir().unwrap();
        prepare(root.path(), &[]).unwrap();
        let db = Connection::open(root.path().join(DATABASE)).unwrap();
        db.execute_batch(damage).unwrap();
        assert!(prepare(root.path(), &[]).is_err(), "{damage}");
    }
}

#[test]
fn startup_commits_native_tables_and_visibility_before_opening_catalog() {
    let root = tempfile::tempdir().unwrap();
    prepare(root.path(), &[]).unwrap();
    let db = Connection::open(root.path().join(DATABASE)).unwrap();
    db.execute_batch(
        "SELECT * FROM visible_project_tasks LIMIT 0;
         SELECT reserved FROM native_acp_submissions LIMIT 0;
         SELECT expires_at,upload_dir FROM native_web_attachments LIMIT 0;
         INSERT INTO managed_projects VALUES ('p','p','/workspace','2026-01-01',0);",
    )
    .unwrap();
    prepare(root.path(), &[]).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM native_changes WHERE kind='projects'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}

#[test]
fn failed_native_upgrade_rolls_back_and_retries_without_touching_source() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("state.sqlite3");
    let old = seed(&path, "p", "t", "codex");
    // 模拟同名索引冲突，强制在附件增列后失败。
    old.execute_batch("CREATE INDEX native_web_attachments_expiry ON managed_tasks(title)")
        .unwrap();
    drop(old);
    let before = fs::read(&path).unwrap();
    assert!(prepare(root.path(), &[]).is_err());
    let db = Connection::open(root.path().join(DATABASE)).unwrap();
    assert!(!db.table_exists(None, "native_acp_submissions").unwrap());
    db.execute_batch("DROP INDEX native_web_attachments_expiry")
        .unwrap();
    prepare(root.path(), &[]).unwrap();
    db.execute_batch("SELECT reserved FROM native_acp_submissions LIMIT 0")
        .unwrap();
    assert_eq!(fs::read(path).unwrap(), before);
}

#[test]
fn refuses_target_linked_to_an_external_desktop_database() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("desktop");
    let path = source.join("catalog.sqlite3");
    drop(seed(&path, "p", "t", "codex"));
    fs::hard_link(&path, dir.path().join(DATABASE)).unwrap();
    assert!(prepare(dir.path(), &[source]).is_err());
    assert!(
        !Connection::open(path)
            .unwrap()
            .table_exists(None, "schema_migrations")
            .unwrap()
    );
}

#[test]
fn read_only_and_full_database_resume_from_the_last_committed_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(DATABASE);
    let schema: Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/src/local-catalog-schema.json"
    ))
    .unwrap();
    let mut db = Connection::open(&path).unwrap();
    // 用 SQLite 页数上限触发真实 SQLITE_FULL，不占满开发机磁盘。
    db.execute_batch("PRAGMA max_page_count=16;").unwrap();
    let upgrade = |db: &mut Connection| {
        crate::sqlite_migrations::upgrade(db, schema["sql"].as_str().unwrap())
    };
    let error = upgrade(&mut db).unwrap_err();
    assert!(error.to_string().contains("full"), "{error}");
    let version = |db: &Connection| {
        db.query_row("SELECT max(version) FROM schema_migrations", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    let last = version(&db);
    assert!((1..35).contains(&last));
    drop(db);
    let mut readonly =
        Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert!(upgrade(&mut readonly).is_err());
    assert_eq!(version(&readonly), last);
    drop(readonly);
    prepare(dir.path(), &[]).unwrap();
    let db = Connection::open(path).unwrap();
    assert_eq!(version(&db), 35);
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
}

#[test]
fn migration_and_doctor_reject_orphan_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let old = seed(&root.join("state.sqlite3"), "p", "t", "codex");
    let damage = "PRAGMA foreign_keys=OFF; UPDATE managed_tasks SET project_id='missing'";
    old.execute_batch(damage).unwrap();
    assert!(prepare(root, &[]).is_err());
    assert!(!root.join(DATABASE).exists());
    old.execute_batch("UPDATE managed_tasks SET project_id='p'")
        .unwrap();
    prepare(root, &[]).unwrap();
    Connection::open(root.join(DATABASE))
        .unwrap()
        .execute_batch(damage)
        .unwrap();
    assert!(
        crate::local_catalog::LocalCatalog::at(root)
            .unwrap()
            .diagnose()
            .is_err()
    );
    assert!(prepare(root, &[]).is_err());
}

#[tokio::test]
async fn migration_does_not_transfer_legacy_upload_deletion_rights() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let old = seed(&root.join("state.sqlite3"), "p", "t", "codex");
    let folder = root.join("attachments/p/web-upload-sample");
    fs::create_dir_all(&folder).unwrap();
    old.execute_batch("CREATE TABLE IF NOT EXISTS native_web_attachments(project_id TEXT,id TEXT,metadata TEXT,PRIMARY KEY(project_id,id));").unwrap();
    old.execute_batch(
        "ALTER TABLE native_web_attachments ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE native_web_attachments ADD COLUMN upload_dir TEXT;
        INSERT INTO native_web_attachments VALUES('p','shared','{}',0,'web-upload-sample')",
    )
    .unwrap();
    prepare(root, &[]).unwrap();
    let catalog = crate::local_catalog::LocalCatalog::at(root).unwrap();
    catalog.collect_uploads().await.unwrap();
    assert!(folder.exists());
    let new = Connection::open(root.join(DATABASE)).unwrap();
    assert_eq!(
        new.query_row("SELECT count(*) FROM native_web_attachments", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        old.query_row("SELECT count(*) FROM native_web_attachments", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}
