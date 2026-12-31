#[path = "app_data_remap.rs"]
mod remap;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

pub const DATABASE: &str = "state-v2.sqlite3";

fn sql_error(error: rusqlite::Error) -> io::Error {
    io::Error::other(error)
}

fn publish(temporary: &Path, target: &Path) -> io::Result<()> {
    // 原子且禁止覆盖，两个端同时首次启动也不会替换对方已经打开的数据库。
    let result = match fs::hard_link(temporary, target) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        result => result,
    };
    fs::remove_file(temporary)?;
    result
}

fn temporary(root: &Path) -> PathBuf {
    root.join(format!(".migration-{}.tmp", uuid::Uuid::new_v4()))
}

fn copy_files(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        let text = name.to_string_lossy();
        // SQLite 必须通过连接读取其 WAL；旧锁、临时文件和符号链接不进入新业务目录。
        if text.contains(".sqlite3")
            || text.starts_with(".acp-")
            || text.starts_with(".daemon-")
            || [
                ".sqlite3",
                ".sqlite3-wal",
                ".sqlite3-shm",
                ".sqlite3-journal",
                ".lock",
                ".tmp",
            ]
            .iter()
            .any(|suffix| text.ends_with(suffix))
        {
            continue;
        }
        let kind = entry.file_type()?;
        let to = target.join(name);
        if kind.is_dir() {
            copy_files(&entry.path(), &to)?;
        } else if kind.is_file() && !to.try_exists()? {
            let temp = temporary(target);
            let result = fs::copy(entry.path(), &temp).and_then(|_| publish(&temp, &to));
            let _ = fs::remove_file(&temp);
            result?;
        }
    }
    Ok(())
}

fn imported(db: &Connection, source: &Path) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT 1 FROM app_storage_migrations WHERE source=?",
        [source.to_string_lossy().as_ref()],
        |_| Ok(true),
    )
    .optional()
    .map(|value| value.unwrap_or(false))
}

// 始终通过只读连接读取已提交的 WAL。二次合库也只 ATTACH 私有快照，
// 避免 BEGIN IMMEDIATE 对仍在使用的旧库申请写锁。
fn snapshot(root: &Path, original: &Path) -> io::Result<tempfile::TempPath> {
    let source = Connection::open_with_flags(original, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(sql_error)?;
    source
        .busy_timeout(Duration::from_secs(5))
        .map_err(sql_error)?;
    check_version(&source)?;
    let temp = crate::atomic_file::create(root)?.into_temp_path();
    source
        .execute(
            "VACUUM INTO ?",
            [temp
                .to_str()
                .ok_or_else(|| io::Error::other("invalid snapshot path"))?],
        )
        .map_err(sql_error)?;
    let copy =
        Connection::open_with_flags(&temp, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sql_error)?;
    check_version(&copy)?;
    let integrity: String = copy
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(sql_error)?;
    if integrity != "ok" {
        return Err(io::Error::other(integrity));
    }
    check_foreign_keys(&copy)?;
    Ok(temp)
}

// integrity_check 不覆盖外键。只读第一个错误，不把任务内容带到日志。
pub(crate) fn check_foreign_keys(db: &Connection) -> io::Result<()> {
    if db
        .prepare("PRAGMA foreign_key_check")
        .and_then(|mut stmt| stmt.exists([]))
        .map_err(sql_error)?
    {
        return Err(io::Error::other("数据库存在无效外键引用"));
    }
    Ok(())
}

fn check_version(db: &Connection) -> io::Result<()> {
    if db
        .table_exists(None, "schema_migrations")
        .map_err(sql_error)?
    {
        let version: i64 = db
            .query_row(
                "SELECT COALESCE(MAX(version),0) FROM schema_migrations",
                [],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if version > 35 {
            return Err(io::Error::other(format!("不支持的数据库版本 {version}")));
        }
    }
    Ok(())
}

/// 迁移发生在任何业务连接打开之前。保留源文件，失败不标记完成，可在下次启动继续。
/// 返回的共享锁必须由应用持有到退出，旧版使用同一文件的独占锁。
pub fn prepare(root: &Path, sources: &[PathBuf]) -> io::Result<fs::File> {
    fs::create_dir_all(root)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
    }
    // 旧版独占宿主时禁止复制仍可投递的计划。新版两端可并行运行，使用 v2 库中的同一份领取状态。
    let owner = fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(".acp-owner"))?;
    owner.try_lock_shared().map_err(|error| match error {
        fs::TryLockError::WouldBlock => {
            io::Error::other("旧版 Codexly 正在运行，请退出旧版 Web 和桌面端后重试")
        }
        fs::TryLockError::Error(error) => error,
    })?;
    // Web 与桌面共用新版启动锁。等待锁后再判定是否需要复制，
    // 已发布的新版库是唯一数据源，重启绝不重新导入同目录的旧库。
    let mut startup =
        Connection::open(root.join(format!("{DATABASE}.startup-lock"))).map_err(sql_error)?;
    startup
        .busy_timeout(Duration::from_secs(5))
        .map_err(sql_error)?;
    let _guard = startup
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    let target = root.join(DATABASE);
    let directories = std::iter::once(root).chain(sources.iter().map(PathBuf::as_path));
    if !target.try_exists()? {
        // VACUUM INTO 包含已提交的 WAL，保留旧库供回退。
        for source in directories.clone() {
            let original = source.join("state.sqlite3");
            if original.try_exists()? {
                let temp = snapshot(root, &original)?;
                publish(&temp, &target)?;
                break;
            }
        }
    }
    if target.is_symlink() {
        return Err(io::Error::other("新版数据库不能是符号链接"));
    }
    // 路径不同也可能是同一文件的硬链接。必须先核对所有来源，再开启 WAL 或执行 DDL。
    if target.try_exists()? {
        for directory in directories {
            for name in ["state.sqlite3", "catalog.sqlite3"] {
                let original = directory.join(name);
                if original.try_exists()? && same_file::is_same_file(&target, &original)? {
                    return Err(io::Error::other("新版数据库不能指向旧库"));
                }
            }
        }
    }
    let mut db = Connection::open(target).map_err(sql_error)?;
    check_version(&db)?;
    crate::sqlite_journal::enable_wal(&db).map_err(sql_error)?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")
        .map_err(sql_error)?;
    let schema: Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/src/local-catalog-schema.json"
    ))?;
    crate::sqlite_migrations::upgrade(
        &mut db,
        schema["sql"]
            .as_str()
            .ok_or_else(|| io::Error::other("invalid storage schema"))?,
    )?;
    let migration: Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/src/app-storage-migration.json"
    ))?;
    {
        let transaction = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_error)?;
        transaction
            .execute_batch(
                migration["normalizeProjectsSql"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("invalid path normalization SQL"))?,
            )
            .map_err(sql_error)?;
        transaction.execute_batch("CREATE TABLE IF NOT EXISTS app_storage_migrations (source TEXT PRIMARY KEY) STRICT").map_err(sql_error)?;
        transaction.commit().map_err(sql_error)?;
    }
    let canonical_root = root.canonicalize()?;
    let mut seen = std::collections::HashSet::new();
    for source in sources {
        if !source.try_exists()? || imported(&db, source).map_err(sql_error)? {
            continue;
        }
        let canonical = source.canonicalize()?;
        if canonical == canonical_root || !seen.insert(canonical.clone()) {
            continue;
        }
        if canonical_root.starts_with(&canonical) {
            return Err(io::Error::other("旧数据目录不能包含新版目录"));
        }
        let normalized = PathBuf::from(crate::local_catalog::project_path(&canonical));
        if imported(&db, &normalized).map_err(sql_error)? {
            continue;
        }
        copy_files(source, root)?;
        let original = ["state.sqlite3", "catalog.sqlite3"]
            .iter()
            .map(|name| source.join(name))
            .find(|path| path.is_file());
        let copy = original
            .as_deref()
            .map(|path| snapshot(root, path))
            .transpose()?;
        if let Some(original) = &copy {
            db.execute(
                "ATTACH DATABASE ? AS legacy",
                [original.to_string_lossy().as_ref()],
            )
            .map_err(sql_error)?;
        }
        let result = (|| {
            let transaction = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(sql_error)?;
            if !imported(&transaction, &normalized).map_err(sql_error)? {
                if original.is_some() {
                    let has_catalog = transaction
                        .query_row(
                            "SELECT 1 FROM legacy.sqlite_master WHERE name='managed_projects'",
                            [],
                            |_| Ok(true),
                        )
                        .optional()
                        .map_err(sql_error)?
                        .unwrap_or(false);
                    if has_catalog {
                        // 同库路径冲突时保留两个项目，文件和任务共用同一份 ID 映射。
                        transaction
                            .execute_batch(migration["prepareProjectsSql"].as_str().ok_or_else(
                                || io::Error::other("invalid project preparation SQL"),
                            )?)
                            .map_err(sql_error)?;
                        remap::remap(
                            &transaction,
                            migration["projectMappingSql"]
                                .as_str()
                                .ok_or_else(|| io::Error::other("invalid project mapping SQL"))?,
                            source,
                            root,
                        )?;
                        transaction
                            .execute_batch(
                                migration["importSql"]
                                    .as_str()
                                    .ok_or_else(|| io::Error::other("invalid migration SQL"))?,
                            )
                            .map_err(sql_error)?;
                    }
                }
                transaction
                    .execute(
                        "INSERT INTO app_storage_migrations VALUES (?)",
                        [normalized.to_string_lossy().as_ref()],
                    )
                    .map_err(sql_error)?;
            }
            transaction.commit().map_err(sql_error)
        })();
        if original.is_some() {
            db.execute_batch("DETACH DATABASE legacy")
                .map_err(sql_error)?;
        }
        result?;
    }
    // 所有来源都成功导入，且项目列表可读后才确认 v16 的重试。保留恢复标志供旧数据核对。
    crate::local_catalog::initialize_native(&mut db, &schema).map_err(io::Error::other)?;
    check_foreign_keys(&db)?;
    let pending: bool = db
        .query_row(
            "SELECT completed=0 FROM project_source_migration WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    if pending {
        db.execute_batch(
            "SELECT id,name,path,created_at,position FROM visible_projects;
             UPDATE project_source_migration SET completed=1 WHERE id=1;",
        )
        .map_err(sql_error)?;
    }
    Ok(owner)
}

#[cfg(test)]
#[path = "app_data_migration_tests.rs"]
mod tests;
