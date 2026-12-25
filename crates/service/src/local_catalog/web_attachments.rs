//! Web 上传是临时引用。待办沿用上传文件，计划、队列和 ACP 已另存独立副本。
use super::*;
use rusqlite::{TransactionBehavior, params};
use std::{fs, io};

pub(super) fn initialize(tx: &rusqlite::Transaction<'_>) -> Result<(), CatalogError> {
    // 旧记录没有上传时间，升级时给予完整的 30 分钟；旧文件可能与桌面共用，不授予删除权。
    let migrated: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('native_web_attachments') WHERE name='expires_at')",
        [], |r| r.get(0),
    ).map_err(db_error)?;
    if !migrated {
        tx.execute_batch(
            "ALTER TABLE native_web_attachments ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE native_web_attachments ADD COLUMN upload_dir TEXT;
            UPDATE native_web_attachments SET expires_at=unixepoch()+1800;
            CREATE INDEX native_web_attachments_expiry ON native_web_attachments(expires_at);",
        )
        .map_err(db_error)?;
    }
    Ok(())
}

fn pinned(db: &Connection, project: &str, id: &str) -> Result<bool, CatalogError> {
    // 纯原生数据库可能尚未执行旧 Web 的待办迁移。
    if !db.table_exists(None, "project_todos").map_err(db_error)? {
        return Ok(false);
    }
    db.query_row("SELECT EXISTS(SELECT 1 FROM project_todos t, json_each(t.record_json,'$.draft.attachments') a
        WHERE t.project_id=? AND json_extract(a.value,'$.id')=?)", [project,id], |r|r.get(0)).map_err(db_error)
}

pub(super) fn read(db: &Connection, p: &Value) -> Result<Value, CatalogError> {
    let project = string(p, "projectId")?;
    let id = string(p, "id")?;
    let row: Option<(String,bool)> = db.query_row(
        "SELECT metadata,expires_at<=unixepoch() FROM native_web_attachments WHERE project_id=? AND id=?",
        [project,id], |r|Ok((r.get(0)?,r.get(1)?)),
    ).optional().map_err(db_error)?;
    let Some((raw, expired)) = row else {
        return Ok(Value::Null);
    };
    if expired && !pinned(db, project, id)? {
        return Ok(Value::Null);
    }
    serde_json::from_str(&raw).map_err(|_| CatalogError::StateUnavailable)
}

// 只从受控目录名重建清理目标，绝不对 metadata.id 或宿主导入的原路径执行删除。
fn remove_upload(root: &Path, project: &str, folder: &str) -> io::Result<()> {
    if project.is_empty()
        || !project
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        || !folder
            .strip_prefix("web-upload-")
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_alphanumeric()))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut path = root.to_owned();
    for part in ["attachments", project, folder] {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        }
    }
    fs::remove_dir_all(path)
}

// 已迁移的 v2 也可能保存了旧版上传目录。旧库仍登记该目录时只回收新版引用，
// 无法确认旧库归属时保留过期行，等下一轮重试。
fn legacy_upload(root: &Path, project: &str, folder: &str) -> Result<bool, CatalogError> {
    let path = root
        .canonicalize()
        .map_err(|_| CatalogError::StateUnavailable)?
        .join("state.sqlite3");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Ok(meta) if meta.is_file() => (),
        _ => return Err(CatalogError::StateUnavailable),
    }
    let old = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(db_error)?;
    if !old
        .prepare(
            "SELECT 1 FROM pragma_table_info('native_web_attachments') WHERE name='upload_dir'",
        )
        .map_err(db_error)?
        .exists([])
        .map_err(db_error)?
    {
        return Ok(false);
    }
    old.prepare("SELECT 1 FROM native_web_attachments WHERE project_id=? AND upload_dir=?")
        .map_err(db_error)?
        .exists([project, folder])
        .map_err(db_error)
}

// 与登记、待办更新串行复查归属。文件删除失败时保留已过期行，下一轮继续回收。
fn reap(db: &Connection, root: &Path, project: &str, id: &str) -> Result<(), CatalogError> {
    let expired: Option<Option<String>> = db.query_row(
        "SELECT upload_dir FROM native_web_attachments WHERE project_id=? AND id=? AND expires_at<=unixepoch()",
        [project,id], |r|r.get(0),
    ).optional().map_err(db_error)?;
    let Some(folder) = expired else { return Ok(()) };
    if pinned(db, project, id)? {
        return Ok(());
    }
    if let Some(folder) = folder
        && !legacy_upload(root, project, &folder)?
    {
        remove_upload(root, project, &folder).map_err(|_| CatalogError::StateUnavailable)?;
    }
    db.execute(
        "DELETE FROM native_web_attachments WHERE project_id=? AND id=?",
        [project, id],
    )
    .map_err(db_error)?;
    Ok(())
}

impl LocalCatalog {
    pub async fn register_upload(
        &self,
        project: String,
        id: String,
        metadata: Value,
        dir: tempfile::TempDir,
    ) -> Result<Value, CatalogError> {
        let store = self.clone();
        // 将独占目录随登记一起移交阻塞线程，HTTP 取消不能删除已提交的副本。
        tokio::task::spawn_blocking(move || {
            let root = store.path.parent().ok_or(CatalogError::StateUnavailable)?;
            store.with_database(|db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
                reap(&tx, root, &project, &id)?;
                let folder = dir.path().file_name().and_then(|s| s.to_str()).ok_or(CatalogError::InvalidMessage)?;
                let inserted = tx.execute(
                    "INSERT INTO native_web_attachments(project_id,id,metadata,expires_at,upload_dir)
                     VALUES(?,?,?,unixepoch()+1800,?) ON CONFLICT DO NOTHING",
                    params![project,id,metadata.to_string(),folder],
                ).map_err(db_error)?;
                if inserted == 0 {
                    return read(&tx, &json!({"projectId":project,"id":id}));
                }
                tx.commit().map_err(db_error)?;
                let _ = dir.keep();
                Ok(metadata)
            })
        }).await.map_err(|_|CatalogError::StateUnavailable)?
    }

    pub async fn collect_uploads(&self) -> Result<(), CatalogError> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let root = store.path.parent().ok_or(CatalogError::StateUnavailable)?;
            let expired = store.with_database(|db| {
                // 一次排除待办引用，避免每分钟为每个长期附件申请写锁并重复扫描待办。
                let mut query = "SELECT project_id,id FROM native_web_attachments WHERE expires_at<=unixepoch()".to_owned();
                if db.table_exists(None, "project_todos").map_err(db_error)? {
                    query.push_str(" AND (project_id,id) NOT IN (
                        SELECT t.project_id,json_extract(a.value,'$.id') FROM project_todos t,
                        json_each(t.record_json,'$.draft.attachments') a WHERE json_type(a.value,'$.id')='text')");
                }
                db.prepare(&query).map_err(db_error)?
                    .query_map([], |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?))).map_err(db_error)?
                    .collect::<Result<Vec<_>,_>>().map_err(db_error)
            })?;
            // 每个候选单独取得连接，避免大量到期文件阻塞前台提交。
            for (project,id) in expired {
                store.with_database(|db| {
                    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
                    if reap(&tx,root,&project,&id).is_err() {
                        log::warn!("Web 临时附件清理失败，将稍后重试");
                        return Ok(());
                    }
                    tx.commit().map_err(db_error)
                })?;
            }
            Ok(())
        }).await.map_err(|_|CatalogError::StateUnavailable)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn upgrade_grants_legacy_uploads_a_ttl_without_deleting_shared_files() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared.txt");
        fs::write(&shared, b"shared").unwrap();
        let db = Connection::open(root.path().join(crate::app_data_migration::DATABASE)).unwrap();
        db.execute_batch("CREATE TABLE native_web_attachments(project_id TEXT NOT NULL,id TEXT NOT NULL,metadata TEXT NOT NULL,PRIMARY KEY(project_id,id)) STRICT;").unwrap();
        db.execute(
            "INSERT INTO native_web_attachments VALUES('p','old',?)",
            [json!({"id":shared}).to_string()],
        )
        .unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        let key = json!({"projectId":"p","id":"old"});
        assert_eq!(
            catalog.call("attachment.read", key.clone()).await.unwrap()["id"],
            json!(shared)
        );
        let ttl: i64 = db
            .query_row(
                "SELECT expires_at-unixepoch() FROM native_web_attachments",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!((1790..=1800).contains(&ttl));
        db.execute(
            "UPDATE native_web_attachments SET expires_at=unixepoch()",
            [],
        )
        .unwrap();
        drop(catalog);
        let catalog = LocalCatalog::at(root.path()).unwrap();
        assert!(
            catalog
                .call("attachment.read", key)
                .await
                .unwrap()
                .is_null()
        );
        catalog.collect_uploads().await.unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM native_web_attachments", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(shared.exists());
    }

    #[tokio::test]
    async fn cleanup_removes_only_unreferenced_uploads_and_retries_failed_deletion() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("input.txt");
        fs::write(&source, b"hello").unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        let mut paths = vec![];
        for key in ["todo", "expired", "consumed", "todo"] {
            let (item, dir) = crate::workspace::import_web_attachment(
                root.path(),
                "p",
                "text",
                source.to_str().unwrap(),
            )
            .await
            .unwrap();
            paths.push(dir.path().to_owned());
            catalog
                .register_upload("p".into(), key.into(), json!(item.attachment), dir)
                .await
                .unwrap();
        }
        assert!(!paths[3].exists());
        let db = Connection::open(root.path().join(crate::app_data_migration::DATABASE)).unwrap();
        db.execute_batch(
            "CREATE TABLE project_todos(project_id TEXT,record_json TEXT);
            UPDATE native_web_attachments SET expires_at=unixepoch() WHERE id!='consumed';",
        )
        .unwrap();
        db.execute(
            "INSERT INTO project_todos VALUES('p',?)",
            [json!({"draft":{"attachments":[{"id":"todo"}]}}).to_string()],
        )
        .unwrap();
        catalog
            .call(
                "attachment.consume",
                json!({"projectId":"p","attachments":[{"id":"consumed"}]}),
            )
            .await
            .unwrap();
        let key = json!({"projectId":"p","id":"todo"});
        assert!(
            !catalog
                .call("attachment.read", key)
                .await
                .unwrap()
                .is_null()
        );
        // 阻止清理器把非目录当作可递归删除的上传目录，恢复后应能重试。
        let backup = root.path().join("backup");
        fs::rename(&paths[1], &backup).unwrap();
        fs::write(&paths[1], b"other").unwrap();
        catalog.collect_uploads().await.unwrap();
        assert!(paths[0].exists());
        assert!(paths[1].is_file());
        assert!(!paths[2].exists());
        fs::remove_file(&paths[1]).unwrap();
        fs::rename(backup, &paths[1]).unwrap();
        db.execute("DELETE FROM project_todos", []).unwrap();
        catalog.collect_uploads().await.unwrap();
        assert!(!paths[0].exists() && !paths[1].exists());
        assert_eq!(fs::read(source).unwrap(), b"hello");
    }
}
