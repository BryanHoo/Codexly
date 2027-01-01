//! 跨进程缓存失效日志只保留资源标识。触发器与原写入同事务，回滚不会发出通知。
use super::*;
use std::collections::BTreeSet;
use std::time::Duration;

pub(super) fn initialize(db: &Connection) -> Result<(), CatalogError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS native_changes(
        seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,project TEXT,task TEXT
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS native_changes_trim AFTER INSERT ON native_changes BEGIN
        DELETE FROM native_changes WHERE seq <= NEW.seq - 1024;
    END;",
    )
    .map_err(db_error)?;
    for (table, kind, project, task, changed) in [
        ("hidden_projects", "projects", "NULL", "NULL", "0"),
        (
            "managed_projects",
            "projects",
            "NULL",
            "NULL",
            "OLD.name IS NOT NEW.name OR OLD.position IS NOT NEW.position OR OLD.path IS NOT NEW.path",
        ),
        (
            "managed_tasks",
            "tasks",
            "COALESCE(NEW.project_id,'temporary')",
            "NULL",
            "OLD.title IS NOT NEW.title OR OLD.status IS NOT NEW.status OR OLD.pinned IS NOT NEW.pinned OR OLD.archived IS NOT NEW.archived OR OLD.updated_at IS NOT NEW.updated_at OR OLD.project_id IS NOT NEW.project_id",
        ),
        (
            "native_acp_queues",
            "queue",
            "(SELECT COALESCE(project_id,'temporary') FROM managed_tasks WHERE id=NEW.task_id)",
            "NEW.task_id",
            "OLD.records IS NOT NEW.records",
        ),
        (
            "saved_prompts",
            "preferences",
            "NULL",
            "NULL",
            "OLD.name IS NOT NEW.name OR OLD.content IS NOT NEW.content OR OLD.project_id IS NOT NEW.project_id",
        ),
        (
            "acp_application_preferences",
            "preferences",
            "NULL",
            "NULL",
            "OLD.settings_json IS NOT NEW.settings_json",
        ),
    ] {
        for action in ["INSERT", "UPDATE", "DELETE"] {
            let mut condition = String::new();
            let mut project = project.to_owned();
            let mut task = task.to_owned();
            if action == "UPDATE" {
                condition = format!("WHEN {changed}");
            }
            if action == "INSERT" && kind == "queue" {
                condition = "WHEN NEW.records <> '[]'".into();
            }
            if action == "DELETE" {
                project = project.replace("NEW.", "OLD.");
                task = task.replace("NEW.", "OLD.");
            }
            let old_scope = if action == "UPDATE" && kind == "tasks" {
                "INSERT INTO native_changes(kind,project) SELECT 'tasks', COALESCE(OLD.project_id,'temporary') WHERE OLD.project_id IS NOT NEW.project_id;"
            } else {
                ""
            };
            // 同类事件共用刷新信号，触发器名必须独立且兼容旧库。提示词不广播标题、项目或正文。
            let trigger = if matches!(table, "hidden_projects" | "saved_prompts") {
                table
            } else {
                kind
            };
            // 所有 SQL 片段均为编译期固定的表名和表达式，外部数据只经 NEW/OLD 进入。
            db.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS native_change_{trigger}_{action}
              AFTER {action} ON {table} {condition} BEGIN
                INSERT INTO native_changes(kind,project,task) VALUES('{kind}',{project},{task});
                {old_scope}
              END;"
            ))
            .map_err(db_error)?;
        }
    }
    Ok(())
}

fn read(db: &Connection, after: i64) -> Result<(i64, Option<Value>), CatalogError> {
    let mut statement = db
        .prepare_cached("SELECT seq,kind,project,task FROM native_changes WHERE seq>? ORDER BY seq")
        .map_err(db_error)?;
    let mut rows = statement.query([after]).map_err(db_error)?;
    let mut latest = after;
    let (mut projects, mut preferences, mut reset) = (false, false, false);
    let mut tasks = BTreeSet::new();
    let mut queues = BTreeSet::new();
    while let Some(row) = rows.next().map_err(db_error)? {
        let seq: i64 = row.get(0).map_err(db_error)?;
        reset |= seq != latest + 1;
        latest = seq;
        match row.get::<_, String>(1).map_err(db_error)?.as_str() {
            "projects" => projects = true,
            "preferences" => preferences = true,
            "tasks" => {
                tasks.insert(row.get::<_, String>(2).map_err(db_error)?);
            }
            "queue" => {
                if let Some(project) = row.get::<_, Option<String>>(2).map_err(db_error)? {
                    queues.insert((project, row.get::<_, String>(3).map_err(db_error)?));
                }
            }
            _ => reset = true,
        }
    }
    if latest == after {
        return Ok((latest, None));
    }
    // 休眠或大量导入使游标落后时，单次通知重读活跃资源，避免广播大量 ID。
    if reset || tasks.len() + queues.len() > 128 {
        reset = true;
        tasks.clear();
        queues.clear();
    }
    Ok((
        latest,
        Some(
            json!({"type":"catalog.changed","reset":reset,"projects":projects,"preferences":preferences,"tasks":tasks,"queues":queues}),
        ),
    ))
}

impl LocalCatalog {
    pub async fn change_cursor(&self) -> Result<i64, CatalogError> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            store.with_database(|db| {
                db.query_row("SELECT COALESCE(MAX(seq),0) FROM native_changes", [], |r| {
                    r.get(0)
                })
                .map_err(db_error)
            })
        })
        .await
        .map_err(|_| CatalogError::StateUnavailable)?
    }

    pub async fn observe_changes(&self, mut cursor: i64, mut publish: impl FnMut(Value)) {
        // 只有后台持有写连接。普通更新只等一帧，合并同一事务后的目录和队列通知；
        // 低频检查持久游标，兼容外部写入和数据库短暂不可用后的补读，不按客户端开轮询。
        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(1400)) => {},
                _ = self.inner.changed.notified() => tokio::time::sleep(Duration::from_millis(16)).await,
            }
            let store = self.clone();
            // 锁冲突后保留原游标；每进程仅一个观察者，Web 连接共享同一个广播通道。
            if let Ok(Ok((next, event))) =
                tokio::task::spawn_blocking(move || store.with_database(|db| read(db, cursor)))
                    .await
            {
                cursor = next;
                if let Some(event) = event {
                    publish(event);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(start_paused = true)]
    async fn idle_observer_wakes_on_local_writes_and_catches_external_changes() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(root.path()).unwrap();
        let cursor = store.change_cursor().await.unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let observer = store.clone();
        let task = tokio::spawn(async move {
            observer
                .observe_changes(cursor, |event| sender.send(event).unwrap())
                .await;
        });
        // 独立连接模拟旧版写入，不会触发后台的本地 Notify。
        tokio::time::sleep(Duration::from_secs(6)).await;
        let external = Connection::open(&store.path).unwrap();
        external
            .execute_batch("INSERT INTO managed_projects VALUES ('p','name','/project','now',0);")
            .unwrap();
        let event = tokio::time::timeout(Duration::from_millis(1500), receiver.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event["projects"], true);
        tokio::time::sleep(Duration::from_secs(4)).await;
        store
            .with_database(|db| {
                db.execute_batch("UPDATE managed_projects SET name='new' WHERE id='p';")
                    .map_err(db_error)
            })
            .unwrap();
        // 本地写入必须由通知直接唤醒，无需等到下一次跨进程轮询。
        let event = tokio::time::timeout(Duration::from_millis(50), receiver.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event["projects"], true);
        task.abort();
    }

    #[test]
    fn changes_are_committed_coalesced_and_bounded() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(root.path()).unwrap();
        store.execute("project.list", &json!({})).unwrap();
        let reader = Connection::open(&store.path).unwrap();
        let writer = Connection::open(&store.path).unwrap();
        writer
            .execute_batch(
                "BEGIN; INSERT INTO managed_projects VALUES ('p','secret','/private','now',0);",
            )
            .unwrap();
        assert!(read(&reader, 0).unwrap().1.is_none());
        writer.execute_batch("ROLLBACK;").unwrap();
        assert!(read(&reader, 0).unwrap().1.is_none());
        writer.execute_batch("INSERT INTO managed_projects VALUES ('p','secret','/private','now',0);
 INSERT INTO managed_tasks(id,project_id,title,cwd,provider,updated_at,pinned,archived,status) VALUES ('t','p','secret','/private','codex',1,0,0,'idle');
 UPDATE managed_tasks SET pinned=1;
 INSERT INTO native_acp_queues VALUES ('t','[]');
 UPDATE native_acp_queues SET records='[{}]';").unwrap();
        let (cursor, event) = read(&reader, 0).unwrap();
        assert_eq!(
            event.unwrap(),
            json!({"type":"catalog.changed","reset":false,"projects":true,"preferences":false,"tasks":["p"],"queues":[["p","t"]]})
        );
        assert!(read(&reader, cursor).unwrap().1.is_none());
        writer
            .execute_batch(
                "INSERT INTO saved_prompts VALUES ('s','title','secret','p','key');
 UPDATE saved_prompts SET name=name;
 UPDATE saved_prompts SET content='edited';
 DELETE FROM saved_prompts;",
            )
            .unwrap();
        let (next, event) = read(&reader, cursor).unwrap();
        assert_eq!(next, cursor + 3);
        assert_eq!(
            event.unwrap(),
            json!({"type":"catalog.changed","reset":false,"projects":false,"preferences":true,"tasks":[],"queues":[]})
        );
        writer.execute_batch("WITH RECURSIVE numbers(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM numbers WHERE x<1025) INSERT INTO native_changes(kind) SELECT 'projects' FROM numbers;").unwrap();
        assert_eq!(read(&reader, cursor).unwrap().1.unwrap()["reset"], true);
    }
}
