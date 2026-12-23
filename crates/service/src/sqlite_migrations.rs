//! Web 和桌面启动锁内的版本升级。调用方只传入新版数据库连接。
use rusqlite::{Connection, TransactionBehavior};
use serde::Deserialize;
use std::io;

#[derive(Deserialize)]
struct Migration<'a> {
    version: u16,
    name: &'a str,
    sql: Option<Vec<String>>,
}

pub(super) fn upgrade(db: &mut Connection, catalog_sql: &str) -> io::Result<()> {
    let migrations: Vec<Migration> = serde_json::from_str(include_str!(
        "../../../packages/protocol/src/sqlite-migrations.json"
    ))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
    ) STRICT;",
    )
    .map_err(io::Error::other)?;
    let applied = db
        .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
        .and_then(|mut stmt| {
            stmt.query_map([], |row| {
                Ok((row.get::<_, u16>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(io::Error::other)?;
    // 历史 v13 曾有另一份删除旧列的实现。保留原记录，缺列在最后按实际结构修复。
    for (index, (version, name)) in applied.iter().enumerate() {
        if usize::from(*version) != index + 1
            || migrations
                .get(index)
                .is_none_or(|m| m.version != *version || (*version != 13 && m.name != name))
        {
            return Err(io::Error::other(format!(
                "SQLite 迁移记录不匹配：v{version} {name}"
            )));
        }
    }
    for (index, migration) in migrations.iter().enumerate().skip(applied.len()) {
        let version = migration.version;
        if usize::from(version) != index + 1 || migration.sql.is_none() != (version == 30) {
            return Err(io::Error::other("SQLite 迁移资源无效"));
        }
        let sql = migration.sql.as_ref().map(|lines| lines.join("\n"));
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        // v20 重建设置表时会读取旧列，必须先修复历史 v13 删除的字段。
        if version == 20 {
            repair_settings(&tx, version).map_err(io::Error::other)?;
        }
        tx.execute_batch(sql.as_deref().unwrap_or(catalog_sql))
            .map_err(|e| io::Error::other(format!("SQLite v{version} {}: {e}", migration.name)))?;
        // 只有从既有 v14 起步才需要恢复未分配的项目。状态必须与 v15 一起提交，
        // 否则重启时只能看到 v15，无法判断是否经历过旧版的破坏性升级。
        if version == 15 {
            tx.execute(
                "INSERT INTO project_source_migration(id,completed,recover_unassigned) VALUES(1,0,?)",
                [applied.len() == 14],
            ).map_err(io::Error::other)?;
        }
        tx.execute(
            "INSERT INTO schema_migrations(version,name,applied_at)
             VALUES(?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
            rusqlite::params![version, migration.name],
        )
        .map_err(io::Error::other)?;
        tx.commit().map_err(io::Error::other)?;
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(io::Error::other)?;
    repair_settings(&tx, 35).map_err(io::Error::other)?;
    // 版本记录无法保证实际结构完好。只编译关键查询，避免启动时扫描用户数据。
    tx.execute_batch(
        "SELECT execution_json FROM task_queue LIMIT 0;
         SELECT engine_options FROM task_settings LIMIT 0;
         SELECT default_agent, task_title_prompt, prompt_optimization_prompt FROM global_settings LIMIT 0;",
    )
    .map_err(io::Error::other)?;
    let triggers: i64 = tx.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name IN
         ('shared_project_insert','shared_project_update','shared_project_delete','shared_task_delete')",
        [],
        |row| row.get(0),
    ).map_err(io::Error::other)?;
    if triggers != 4 {
        return Err(io::Error::other("SQLite v34 项目与任务同步触发器不完整"));
    }
    tx.execute(
        "INSERT OR IGNORE INTO project_source_migration(id,completed,recover_unassigned) VALUES(1,0,0)",
        [],
    ).map_err(io::Error::other)?;
    tx.commit().map_err(io::Error::other)
}

fn repair_settings(tx: &Connection, version: u16) -> rusqlite::Result<()> {
    for (introduced, column, sql) in [
        (12, "fast_mode", "ALTER TABLE global_settings ADD COLUMN fast_mode INTEGER NOT NULL DEFAULT 0 CHECK(fast_mode IN (0,1));"),
        (7, "commit_message_reasoning_effort", "ALTER TABLE global_settings ADD COLUMN commit_message_reasoning_effort TEXT NOT NULL DEFAULT '';
        UPDATE global_settings SET commit_message_reasoning_effort=reasoning_effort;"),
        (23, "pet_enabled", "ALTER TABLE global_settings ADD COLUMN pet_enabled INTEGER NOT NULL DEFAULT 0 CHECK(pet_enabled IN (0,1));"),
        (23, "pet_id", "ALTER TABLE global_settings ADD COLUMN pet_id TEXT;"),
    ] {
        if introduced <= version && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('global_settings') WHERE name=?)",
            [column],
            |row| row.get::<_,bool>(0),
        )? {
            tx.execute_batch(sql)?;
        }
    }
    Ok(())
}
