use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
};
mod acp_plan_commit;
#[cfg(test)]
mod acp_plan_commit_tests;
mod acp_plan_completion;
#[cfg(test)]
mod acp_plan_completion_tests;
#[cfg(test)]
mod acp_plan_history_tests;
mod acp_plan_index;
#[cfg(test)]
mod acp_plan_index_tests;
#[cfg(test)]
mod acp_plan_resource_tests;
mod acp_plan_resources;
#[cfg(test)]
mod acp_plan_scan_tests;
mod acp_plan_state;
#[cfg(test)]
mod acp_plan_state_tests;
mod acp_plan_validation;
#[cfg(test)]
mod acp_task_titles_tests;
pub mod application_preferences;
mod legacy_drafts;
mod legacy_preferences;
mod plan_migration;
pub use legacy_preferences::migrate_global_instructions;
#[cfg(test)]
mod application_preferences_tests;
pub use acp_plan_validation::{valid as valid_plan_definition, valid_plan_schedule};
#[cfg(test)]
mod acp_scheduled_plan_tests;
mod acp_scheduled_plans;
mod acp_storage_locks;
mod acp_submissions;
pub use acp_submissions::confirmed_not_submitted;
mod acp_task_titles;
mod changes;
mod operations;
#[cfg(test)]
mod preview_tests;
pub mod questions;
mod queue;
mod queue_attachments;
mod queue_legacy_files;
mod settings;
mod todos;
mod web_attachments;

mod previews;
#[cfg(test)]
mod rollback_tests;
mod saved_prompts;
#[cfg(test)]
mod sidebar_tests;

#[cfg(test)]
mod acp_submission_tests;

#[derive(Clone)]
pub struct LocalCatalog {
    inner: Arc<SharedConnection>,
    path: PathBuf,
}
struct SharedConnection {
    changed: tokio::sync::Notify,
    legacy_locks: Mutex<Option<Connection>>,
    database: Mutex<Option<Connection>>,
}
static STORES: OnceLock<Mutex<HashMap<PathBuf, Weak<SharedConnection>>>> = OnceLock::new();

/// Windows 原生 canonicalize 返回扩展路径，移除前缀以与 Node realpath 的项目身份一致。
pub fn project_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned()
    }
}

// Windows 的 canonicalize 会添加扩展前缀，Web 路径和旧版索引可能只保留普通盘符或 UNC 路径。
pub(crate) fn matches_root(path: &Path, canonical: &Path) -> bool {
    path == canonical || path == Path::new(&project_path(canonical))
}

impl LocalCatalog {
    pub fn at(app_data: &Path) -> Result<Self, CatalogError> {
        let path = app_data.join(crate::app_data_migration::DATABASE);
        let mut stores = STORES
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| CatalogError::StateUnavailable)?;
        if let Some(inner) = stores.get(&path).and_then(Weak::upgrade) {
            return Ok(Self { inner, path });
        }
        // The registry shares live stores without keeping SQLite files open after their users exit.
        stores.retain(|_, store| store.strong_count() > 0);
        let inner = Arc::new(SharedConnection {
            changed: tokio::sync::Notify::new(),
            legacy_locks: Mutex::new(None),
            database: Mutex::new(None),
        });
        stores.insert(path.clone(), Arc::downgrade(&inner));
        Ok(Self { inner, path })
    }
    /// 只查询可执行的持久工作。自动续发由宿主的在途任务持有，不能用静态队列记录判断，
    /// 否则等待用户处理的未知回执、缺失附件和被编辑阻塞的消息会让后台永久驻留。
    pub async fn has_pending_work(&self) -> Result<bool, CatalogError> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            store.with_database(|db| {
                db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM managed_tasks WHERE status='active')
                     OR EXISTS(SELECT 1 FROM acp_task_titles WHERE state='claimed')
                     OR EXISTS(SELECT 1 FROM acp_plan_runs WHERE status='claimed')
                     OR EXISTS(SELECT 1 FROM acp_plan_completions)
                     OR EXISTS(SELECT 1 FROM acp_plan_state s JOIN visible_acp_plans i USING(source,schedule_id)
                               WHERE i.enabled=1 AND s.next_run_at IS NOT NULL AND s.definition_revision=i.revision
                               AND NOT EXISTS(SELECT 1 FROM acp_plan_runs r WHERE r.source=s.source
                                   AND r.schedule_id=s.schedule_id AND r.status='unknown'))",
                    [],
                    |row| row.get(0),
                ).map_err(db_error)
            })
        }).await.map_err(|_| CatalogError::StateUnavailable)?
    }

    /// 只在后台已取得独占锁、旧宿主彻底退出时恢复。新宿主必须等此事务完成再接收请求。
    pub async fn recover_interrupted_tasks(&self) -> Result<(), CatalogError> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            store.with_database(|db| {
                // 早期桌面端曾把断连写成 failed。任务目录用 idle 表示可管理状态，回合失败由事件或历史记录表示。
                let tx = db.transaction().map_err(db_error)?;
                tx.execute(
                    "UPDATE managed_tasks SET status='idle' WHERE status IN ('active','failed')",
                    [],
                )
                .map_err(db_error)?;
                // 只有退出的宿主持有这些令牌。不能让无人可完成的旧请求阻止休眠，也不能再次发送生成请求。
                tx.execute(
                    "UPDATE acp_task_titles SET state='done',token=NULL WHERE state='claimed'",
                    [],
                )
                .map_err(db_error)?;
                tx.commit().map_err(db_error)
            })
        })
        .await
        .map_err(|_| CatalogError::StateUnavailable)?
    }
    /// 反向请求只开放宿主所需的目录操作。桌面与 Web 禁止通过宿主直接写项目、提交回执和计划。
    pub async fn acp_response(&self, mut message: Value) -> Value {
        let payload = message["payload"].take();
        let result = match message["operation"].as_str() {
            Some(
                // 普通聊天首发会保存预览，辅助生成发送提示词前会登记独立的后台会话。
                operation @ ("acp.queue"
                | "task.read"
                | "task.put"
                | "task.patch"
                | "task.preview"
                | "task.list"
                | "task.remove"
                | "app.preferences.read"
                | "app.preferences.patch"
                | "acp.title.claim"
                | "acp.title.finish"
                | "acp.session.background"
                // 默认配置读取可能触发历史目录发现，需要项目、已有绑定和后台会话索引。
                // 项目首次预览模型时，宿主按 ID 读取已登记的主目录来复用聊天连接。
                | "project.read"
                | "project.list"
                | "acp.session.bindings"
                | "acp.session.rebind"
                | "acp.storage.read"
                | "acp.storage.claim"
                | "acp.storage.release"),
            ) => self
                .call(operation, payload)
                .await
                .map_err(|error| error.to_string()),
            _ => Err("Unsupported ACP catalog operation".to_owned()),
        };
        match result {
            Ok(result) => {
                let mut reply = json!({"catalogId":message["catalogId"]});
                reply["result"] = result;
                reply
            }
            Err(error) => json!({"catalogId":message["catalogId"],"error":error}),
        }
    }
    pub async fn call(&self, operation: &str, payload: Value) -> Result<Value, CatalogError> {
        let this = self.clone();
        let operation = operation.to_owned();
        // SQLite 全部在阻塞池执行，绝不占用 Tokio 的流式响应与 IPC 线程。
        tokio::task::spawn_blocking(move || this.execute(&operation, &payload))
            .await
            .map_err(|_| CatalogError::StateUnavailable)?
    }
    fn execute(&self, operation: &str, payload: &Value) -> Result<Value, CatalogError> {
        // 首次领取就固定使用旧版能识别的租约表。不得因为旧库稍后出现而切换锁源。
        if matches!(
            operation,
            "acp.storage.read" | "acp.storage.claim" | "acp.storage.release"
        ) {
            let mut locks = self
                .inner
                .legacy_locks
                .lock()
                .map_err(|_| CatalogError::StateUnavailable)?;
            if locks.is_none() {
                let root = self.path.parent().ok_or(CatalogError::StateUnavailable)?;
                std::fs::create_dir_all(root).map_err(|_| CatalogError::StateUnavailable)?;
                // macOS 的 /var 等上级目录可能是系统别名，仅禁止跟随数据库文件本身的链接。
                let root = root
                    .canonicalize()
                    .map_err(|_| CatalogError::StateUnavailable)?;
                let db = Connection::open_with_flags(
                    root.join("state.sqlite3"),
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                        | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
                        | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
                )
                .map_err(db_error)?;
                acp_storage_locks::initialize(&db)?;
                *locks = Some(db);
            }
            return acp_storage_locks::execute(
                locks.as_mut().ok_or(CatalogError::StateUnavailable)?,
                operation,
                payload,
            );
        }
        if operation == "acp.queue"
            && matches!(
                payload["action"].as_str(),
                Some("allocate" | "reconcile" | "legacyAttachments")
            )
        {
            return self.queue_attachments(payload);
        }
        self.with_database(|db| operations::execute(db, operation, payload))
    }
    // 类型化二进制端口共用连接初始化与互斥，避免把字节转成 JSON。
    /// 复用业务连接的实际 PRAGMA。写入探针始终回滚，诊断不能占用迁移版本。
    pub fn diagnose(&self) -> Result<Value, CatalogError> {
        self.with_database(|db| {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_error)?;
            tx.execute("INSERT INTO schema_migrations VALUES(-1,'doctor',datetime('now'))", []).map_err(db_error)?;
            tx.rollback().map_err(db_error)?;
            crate::app_data_migration::check_foreign_keys(db).map_err(|_| CatalogError::StateUnavailable)?;
            db.query_row(
                "SELECT (SELECT max(version) FROM schema_migrations), integrity_check, journal_mode,
                    foreign_keys, synchronous, timeout FROM pragma_integrity_check,
                    pragma_journal_mode, pragma_foreign_keys, pragma_synchronous, pragma_busy_timeout",
                [],
                |row| Ok(json!({
                    "migrationVersion": row.get::<_,i64>(0)?,
                    "integrityCheck": row.get::<_,String>(1)?,
                    "journalMode": row.get::<_,String>(2)?,
                    "foreignKeys": row.get::<_,bool>(3)?,
                    "synchronous": if row.get::<_,i64>(4)? == 2 { "full" } else { "unknown" },
                    "busyTimeout": row.get::<_,i64>(5)?,
                    "writable": true
                })),
            ).map_err(db_error)
        })
    }

    fn with_database<R>(
        &self,
        action: impl FnOnce(&mut Connection) -> Result<R, CatalogError>,
    ) -> Result<R, CatalogError> {
        let mut guard = self
            .inner
            .database
            .lock()
            .map_err(|_| CatalogError::StateUnavailable)?;
        if guard.is_none() {
            if let Some(parent) = self.path.parent() {
                std::fs::create_dir_all(parent).map_err(|_| CatalogError::StateUnavailable)?;
            }
            let mut db = Connection::open(&self.path).map_err(db_error)?;
            super::sqlite_journal::enable_wal(&db).map_err(db_error)?;
            db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")
                .map_err(db_error)?;
            let schema: Value = serde_json::from_str(include_str!(
                "../../../../packages/protocol/src/local-catalog-schema.json"
            ))
            .map_err(|_| CatalogError::InvalidMessage)?;
            // 独立使用的原生目录没有 Web 版本表。两端正式启动时已在启动锁内完成初始化，
            // 重开业务连接只做历史预览恢复，避免重复取写锁和执行 DDL。
            if !db
                .table_exists(None, "schema_migrations")
                .map_err(db_error)?
            {
                initialize_native(&mut db, &schema)?;
            }
            if let Some(source) = previews::codefree_source() {
                previews::recover_empty_codefree_sessions(&mut db, &source, &schema)?;
            }
            if let Some(source) = previews::default_source() {
                previews::recover_background_sessions(&mut db, &source, &schema)?;
                previews::recover(&mut db, &source)?;
            }
            *guard = Some(db);
        }
        let db = guard.as_mut().ok_or(CatalogError::StateUnavailable)?;
        let previous = db.total_changes();
        let result = action(db);
        // 只把本连接的写入作为唤醒信号。回滚等情况由观察者按已提交的日志判定。
        if db.total_changes() != previous {
            self.inner.changed.notify_one();
        }
        result
    }
}

/// 原生表、旧行回填、可见性视图和变更触发器一起提交，失败后可整批重试。
pub(crate) fn initialize_native(conn: &mut Connection, schema: &Value) -> Result<(), CatalogError> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let db = &tx;
    if !db
        .table_exists(None, "managed_projects")
        .map_err(db_error)?
    {
        db.execute_batch(string(schema, "sql")?).map_err(db_error)?;
    }
    saved_prompts::initialize(db)?;
    application_preferences::initialize(db)?;
    acp_task_titles::initialize(db)?;
    acp_storage_locks::initialize(db)?;
    acp_submissions::initialize(db)?;
    queue::initialize(db)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS native_project_defaults(
            project_id TEXT PRIMARY KEY REFERENCES managed_projects(id) ON DELETE CASCADE,
            settings TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS native_task_removals(
            digest BLOB PRIMARY KEY
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS native_todo_creations(
            project_id TEXT NOT NULL REFERENCES managed_projects(id) ON DELETE CASCADE,
            todo_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
            PRIMARY KEY(project_id,todo_id)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS native_draft_imports(
            project_id TEXT NOT NULL, draft_id TEXT NOT NULL, PRIMARY KEY(project_id,draft_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS native_web_attachments(
            project_id TEXT NOT NULL, id TEXT NOT NULL, metadata TEXT NOT NULL,
            PRIMARY KEY(project_id,id)
        ) STRICT;",
    )
    .map_err(db_error)?;
    web_attachments::initialize(db)?;
    acp_scheduled_plans::initialize(db)?;
    acp_plan_completion::initialize(db)?;
    acp_plan_resources::initialize(db)?;
    // 两端共享幂等增量表；桌面先升级时也能与既有 Web 表列顺序兼容。
    db.execute_batch(string(schema, "previewSql")?)
        .map_err(db_error)?;
    db.execute_batch(string(schema, "acpBackgroundSchemaSql")?)
        .map_err(db_error)?;
    db.execute_batch(string(schema, "acpEmptyCodefreeSchemaSql")?)
        .map_err(db_error)?;
    db.execute_batch(string(schema, "projectVisibilitySql")?)
        .map_err(db_error)?;
    changes::initialize(db)?;
    db.execute_batch("SELECT * FROM visible_project_tasks LIMIT 0")
        .map_err(db_error)?;
    tx.commit().map_err(db_error)
}

fn db_error(error: rusqlite::Error) -> CatalogError {
    log::error!("本地目录数据库操作失败: {error}");
    CatalogError::StateUnavailable
}
fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str, CatalogError> {
    value[key].as_str().ok_or(CatalogError::InvalidMessage)
}
fn project(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"path":row.get::<_,String>(2)?,"createdAt":row.get::<_,String>(3)?}),
    )
}
fn task(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut value = json!({"id":row.get::<_,String>(0)?,"projectId":row.get::<_,Option<String>>(1)?,"title":row.get::<_,String>(2)?,"cwd":row.get::<_,String>(3)?,
        "provider":row.get::<_,String>(4)?,"sessionId":row.get::<_,Option<String>>(5)?,"updatedAt":row.get::<_,f64>(6)?,"pinned":row.get::<_,bool>(7)?,"archived":row.get::<_,bool>(8)?,"status":row.get::<_,String>(9)?});
    if let Some(preview) = row
        .get::<_, Option<String>>(10)?
        .filter(|value| !value.is_empty())
    {
        value["preview"] = json!(preview);
    }
    Ok(value)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn acp_callbacks_preserve_catalog_id_and_reject_privileged_writes() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        // 使用原生目录可接受的项目，确保拒绝发生在宿主权限边界，而非参数校验。
        let project = json!({
            "id":"p", "name":"项目", "path":dir.path(), "createdAt":"2026-10-15T00:00:00Z"
        });
        for operation in [
            "project.put",
            "acp.plan.set",
            "acp.submission.retry",
            "task.bindings",
            "acp.session.background.list",
        ] {
            let response = store
                .acp_response(json!({
                    "catalogId":41, "operation":operation, "payload":project
                }))
                .await;
            assert_eq!(
                response,
                json!({"catalogId":41,"error":"Unsupported ACP catalog operation"}),
                "{operation}"
            );
        }
        let list = json!({"catalogId":42,"operation":"project.list","payload":{}});
        assert_eq!(
            store.acp_response(list.clone()).await,
            json!({"catalogId":42,"result":[]})
        );
        store.call("project.put", project).await.unwrap();
        let response = store.acp_response(list).await;
        assert_eq!(response["catalogId"], 42);
        assert_eq!(response["result"][0]["id"], "p");
    }

    #[test]
    fn reads_web_history_and_observes_external_commits() {
        let dir = tempfile::tempdir().unwrap();
        let db = Connection::open(dir.path().join(crate::app_data_migration::DATABASE)).unwrap();
        let schema: Value = serde_json::from_str(include_str!(
            "../../../../packages/protocol/src/local-catalog-schema.json"
        ))
        .unwrap();
        db.execute_batch(schema["sql"].as_str().unwrap()).unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        assert_eq!(
            store.execute("task.bindings", &Value::Null).unwrap(),
            json!([])
        );
        db.execute("INSERT INTO managed_tasks VALUES ('web-task',NULL,'Web 历史','/workspace','acp-fixture','session',1,0,0,'idle')", []).unwrap();
        assert_eq!(
            store
                .execute("task.read", &json!({"id":"web-task"}))
                .unwrap()["title"],
            "Web 历史"
        );
        store
            .execute("task.patch", &json!({"id":"web-task","title":"桌面修改"}))
            .unwrap();
        assert_eq!(
            db.query_row(
                "SELECT title FROM managed_tasks WHERE id='web-task'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "桌面修改"
        );
    }

    #[test]
    fn unsupported_engines_are_excluded_from_task_reads_and_writes() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        let task = json!({"id":"t","provider":"unsupported","title":"t","cwd":"/work","updatedAt":1,"status":"idle"});
        assert!(store.execute("task.put", &task).is_err());

        // 用外部连接写入现有记录，验证读取和分页都不会暴露已不支持的任务。
        let db = Connection::open(&store.path).unwrap();
        db.execute("INSERT INTO managed_tasks VALUES ('t',NULL,'t','/work','unsupported','s',1,0,0,'idle')", []).unwrap();
        assert!(
            store
                .execute("task.read", &json!({"id":"t"}))
                .unwrap()
                .is_null()
        );
        assert_eq!(
            store.execute("task.list", &json!({})).unwrap()["data"],
            json!([])
        );
        assert_eq!(
            store.execute("task.bindings", &Value::Null).unwrap(),
            json!([])
        );
    }

    #[test]
    fn engine_binding_should_reject_replacement_and_allow_cross_engine_session_ids() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        let task = json!({"id":"acp-fixture-task","projectId":null,"title":"会话","cwd":"/workspace","provider":"acp-fixture","sessionId":null,"updatedAt":100,"pinned":false,"archived":false,"status":"idle"});
        store.execute("task.put", &task).unwrap();
        store
            .execute(
                "task.patch",
                &json!({"id":"acp-fixture-task","sessionId":"native"}),
            )
            .unwrap();
        store
            .execute(
                "task.patch",
                &json!({"id":"acp-fixture-task","sessionId":"native"}),
            )
            .unwrap();
        for patch in [
            json!({"id":"acp-fixture-task","provider":"codex"}),
            json!({"id":"acp-fixture-task","projectId":"other"}),
            json!({"id":"acp-fixture-task","sessionId":"other"}),
            json!({"id":"acp-fixture-task","sessionId":null}),
        ] {
            assert!(store.execute("task.patch", &patch).is_err());
        }
        let mut collision = task.clone();
        collision["provider"] = json!("codex");
        assert!(store.execute("task.put", &collision).is_err());
        collision["id"] = json!("codex-task");
        collision["sessionId"] = json!("native");
        store.execute("task.put", &collision).unwrap();
        store
            .execute(
                "acp.session.background",
                &json!({"engine":"acp-fixture","sessionId":"background"}),
            )
            .unwrap();
        assert_eq!(
            store
                .execute(
                    "acp.session.bindings",
                    &json!({"engine":"acp-fixture","sessionIds":["native","missing"]})
                )
                .unwrap(),
            json!({"native":false})
        );
        assert_eq!(
            store
                .execute(
                    "acp.session.bindings",
                    &json!({"engine":"acp-fixture","sessionIds":["native","background"]})
                )
                .unwrap(),
            json!({"native":false, "background":false})
        );
        drop(store);
        let reopened = LocalCatalog::at(dir.path()).unwrap();
        let actual = reopened
            .execute("task.read", &json!({"id":"acp-fixture-task"}))
            .unwrap();
        assert_eq!(actual["provider"], "acp-fixture");
        assert_eq!(actual["sessionId"], "native");
    }

    #[test]
    fn acp_rebind_should_only_replace_the_expected_codex_session() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        for (id, provider) in [("task", "codex"), ("other", "acp-fixture")] {
            store.execute("task.put", &json!({"id":id,"projectId":null,"title":"手动名称","cwd":"/workspace","provider":provider,"sessionId":"old","updatedAt":100,"pinned":true,"archived":false,"status":"idle"})).unwrap();
        }
        let rebind = |id, expected| {
            store
                .execute(
                    "acp.session.rebind",
                    &json!({"id":id,"sessionId":"new","expectedSessionId":expected}),
                )
                .unwrap()
        };
        assert_eq!(rebind("task", "stale"), false);
        assert_eq!(rebind("other", "old"), false);
        assert_eq!(rebind("task", "old"), true);
        assert_eq!(rebind("task", "old"), false);
        let task = store.execute("task.read", &json!({"id":"task"})).unwrap();
        assert_eq!(task["sessionId"], "new");
        assert_eq!(task["title"], "手动名称");
        assert_eq!(task["pinned"], true);
    }

    #[test]
    fn catalog_should_release_database_after_last_user_and_reopen_persisted_data() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        let shared = LocalCatalog::at(dir.path()).unwrap();
        assert!(Arc::ptr_eq(&store.inner, &shared.inner));
        store
            .execute(
                "project.put",
                &json!({"id":"p","name":"project","path":"/workspace","createdAt":"2026-10-15T00:00:00Z"}),
            )
            .unwrap();
        let released = Arc::downgrade(&store.inner);
        drop(store);
        assert!(released.upgrade().is_some());
        drop(shared);
        assert!(released.upgrade().is_none());

        let reopened = LocalCatalog::at(dir.path()).unwrap();
        assert_eq!(
            reopened
                .execute("project.read", &json!({"id":"p"}))
                .unwrap()["name"],
            "project"
        );
        drop(reopened);
        dir.close().unwrap();
    }

    #[tokio::test]
    async fn persists_local_lifecycle_without_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        store.call("project.put",json!({"id":"p","name":"项目","path":"/workspace","createdAt":"2026-10-15T00:00:00Z"})).await.unwrap();
        store.call("task.put",json!({"id":"local","projectId":"p","title":"任务","cwd":"/workspace","provider":"codex","sessionId":"native","updatedAt":100,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
        store
            .call(
                "task.patch",
                json!({"id":"local","title":"本地名称","archived":true}),
            )
            .await
            .unwrap();
        assert_eq!(
            store
                .call("task.list", json!({"projectId":"p"}))
                .await
                .unwrap()["data"],
            json!([])
        );
        let page = store
            .call("task.list", json!({"projectId":"p","archived":true}))
            .await
            .unwrap();
        assert_eq!(page["data"][0]["title"], "本地名称");
        assert_eq!(page["data"][0]["sessionId"], "native");
    }

    #[tokio::test]
    async fn search_filters_selected_engines_before_pagination() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(dir.path()).unwrap();
        for (id, provider, time) in [
            ("new", "codex", 3),
            ("match", "acp-fixture", 2),
            ("older", "acp-fixture", 1),
        ] {
            store.call("task.put", json!({"id":id,"provider":provider,"updatedAt":time,"projectId":null,"title":"搜索","cwd":"/tmp","sessionId":null,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
        }
        let page = store
            .call("task.list", json!({"providers":["acp-fixture"],"limit":1}))
            .await
            .unwrap();
        assert_eq!(page["data"][0]["id"], "match");
        // 两端直接查询目录得到的分页游标也可由旧宿主通过反向协议继续读取。
        let next = store
            .acp_response(json!({"catalogId":43,"operation":"task.list","payload":{
                "providers":["acp-fixture"],"limit":1,"cursor":page["nextCursor"]
            }}))
            .await;
        assert_eq!(next["catalogId"], 43);
        assert_eq!(next["result"]["data"][0]["id"], "older");
        assert_eq!(next["result"]["nextCursor"], Value::Null);
    }
}

pub mod sidebar;

#[derive(Debug, thiserror::Error)]
pub enum CatalogError {
    #[error("PROJECT_NOT_FOUND")]
    ProjectNotFound,
    #[error("duplicate")]
    DuplicatePrompt,
    #[error("SAVED_PROMPT_CHANGED")]
    SavedPromptChanged,
    #[error("PROJECT_PATH_IN_USE")]
    ProjectPathInUse,
    #[error("PROJECT_NAME_CHANGED")]
    ProjectNameChanged,
    #[error("PROJECT_ROOT_CHANGED")]
    ProjectRootChanged,
    #[error("task execution binding is immutable")]
    ImmutableBinding,
    #[error("stop the running task before removing it")]
    TaskRunning,
    #[error("invalid local catalog request or missing record")]
    InvalidMessage,
    #[error("local catalog storage is unavailable")]
    StateUnavailable,
}
