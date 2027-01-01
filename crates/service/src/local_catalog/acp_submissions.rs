use super::{CatalogError, db_error, string};
use crate::acp_task_creation::submission_digest;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

pub(super) fn initialize(tx: &rusqlite::Transaction<'_>) -> Result<(), CatalogError> {
    // 原生提交账本独立于厂商配置；与任务同库，删除任务时同步回收，无额外后台线程。
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS native_acp_submissions (
      project_id TEXT NOT NULL, submission_key TEXT NOT NULL, task_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL, result_json TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_id,submission_key)) STRICT;
      CREATE INDEX IF NOT EXISTS native_acp_submissions_task ON native_acp_submissions(task_id);
      CREATE INDEX IF NOT EXISTS native_acp_submissions_completed ON native_acp_submissions(
        updated_at,length(CAST(result_json AS BLOB))) WHERE result_json IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS delete_native_acp_submissions AFTER DELETE ON managed_tasks
      BEGIN DELETE FROM native_acp_submissions WHERE task_id=OLD.id; END;",
    )
    .map_err(db_error)?;
    let reserved: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM pragma_table_info('native_acp_submissions') WHERE name='reserved'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    if reserved.is_none() {
        // 旧未完成记录缺省仍视为已发送，升级不能把未知结果误判成可重试。
        tx.execute_batch("ALTER TABLE native_acp_submissions ADD COLUMN reserved INTEGER NOT NULL DEFAULT 1 CHECK(reserved IN (0,1));").map_err(db_error)?;
    }
    // 完整回执可随任务删除或过期回收，发送身份不能回收。只保留项目和键的定长摘要，
    // 不保留正文、参数、用户原键或任务标识。建表与回填同一事务，升级中断不会漏掉旧键。
    if !tx
        .table_exists(None, "native_acp_submission_keys")
        .map_err(db_error)?
    {
        tx.execute_batch("CREATE TABLE native_acp_submission_keys(digest BLOB PRIMARY KEY) STRICT, WITHOUT ROWID;").map_err(db_error)?;
        let mut source = tx
            .prepare("SELECT project_id,submission_key FROM native_acp_submissions")
            .map_err(db_error)?;
        let mut save = tx
            .prepare("INSERT INTO native_acp_submission_keys VALUES(?)")
            .map_err(db_error)?;
        let rows = source
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_error)?;
        for row in rows {
            let (project, key) = row.map_err(db_error)?;
            save.execute([submission_digest(&project, &key)])
                .map_err(db_error)?;
        }
    }
    Ok(())
}

fn retired(db: &Connection, project: &str, key: &str) -> Result<bool, CatalogError> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM native_acp_submission_keys WHERE digest=?1
         AND NOT EXISTS(SELECT 1 FROM native_acp_submissions WHERE project_id=?2 AND submission_key=?3))",
        params![submission_digest(project, key), project, key],
        |row| row.get(0),
    )
    .map_err(db_error)
}

pub(super) fn execute(db: &mut Connection, op: &str, p: &Value) -> Result<Value, CatalogError> {
    if op == "acp.submission.task" {
        // 连续修正配置时，新键仍指向第一次建的任务。这里只定位，转交资格由写事务重查。
        return db.query_row(
            "SELECT task_id FROM native_acp_submissions WHERE project_id=? AND submission_key=?",
            params![string(p, "projectId")?, string(p, "key")?],
            |row| row.get::<_,String>(0),
        ).map(Value::String).map_err(db_error);
    }
    let project = string(p, "projectId")?;
    let key = string(p, "key")?;
    if op == "acp.submission.previous" {
        // 首发在建任务和分配临时目录前先排除已清理的键。正式占用时仍在事务内复核。
        if retired(db, project, key)? {
            return Err(CatalogError::InvalidMessage);
        }
        let record: Option<String> = db
            .query_row(
                "SELECT record_json FROM task_submissions WHERE project_id=? AND submission_key=?",
                params![project, key],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?;
        return Ok(record.map_or(Value::Null, Value::String));
    }
    let task = string(p, "taskId")?;
    let fingerprint = string(p, "fingerprint")?;
    if project.len() > 1024
        || task.len() > 1024
        || key.len() > 128
        || fingerprint.len() > 256
        || project.is_empty()
        || task.is_empty()
        || key.trim().is_empty()
        || fingerprint.is_empty()
    {
        return Err(CatalogError::InvalidMessage);
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let current: Option<(String, String, Option<String>, i64)> = tx.query_row(
        "SELECT task_id,fingerprint,result_json,reserved FROM native_acp_submissions WHERE project_id=? AND submission_key=?",
        params![project,key], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))
        .optional().map_err(db_error)?;
    if let Some((stored_task, stored_fingerprint, _, _)) = &current
        && (stored_task != task || stored_fingerprint != fingerprint)
    {
        let original = p["orderedFingerprint"].as_str() == Some(stored_fingerprint);
        if stored_task != task
            || (!original
                && p["previousFingerprint"].as_str() != Some(stored_fingerprint)
                && p["previousTurnFingerprint"].as_str() != Some(stored_fingerprint))
        {
            return Ok(json!({"status":"conflict"}));
        }
        // 已消费附件和引导请求在预读时直接重放。若完整输入只有键顺序不同，
        // 此时就可以归一化。涉及参数转换或补记回合设置时仍需等正式占用。
        // 只改指纹，绝不重置已完成或未决的投递状态。
        if op != "acp.submission.read" || (original && p.get("turnOptions").is_none()) {
            tx.execute("UPDATE native_acp_submissions SET fingerprint=? WHERE project_id=? AND submission_key=?",
                params![fingerprint,project,key]).map_err(db_error)?;
        }
    }
    if current.is_none() && retired(&tx, project, key)? {
        return Ok(json!({"status":"conflict"}));
    }
    let now = jiff::Timestamp::now().as_millisecond();
    let response = match op {
        "acp.submission.retry" => {
            // 此操作仅由原生代码在收到宿主的固定未提交错误码时调用，不能暴露给前端。
            if matches!(current, Some((_, _, None, _))) {
                tx.execute(
                    "UPDATE native_acp_submissions SET reserved=0 WHERE project_id=? AND submission_key=?",
                    params![project, key],
                )
                .map_err(db_error)?;
            }
            json!({"status":"available"})
        }
        "acp.submission.read" | "acp.submission.begin" | "acp.submission.recover" => {
            match current {
                Some((_, _, Some(result), _)) => {
                    json!({"status":"completed","result":serde_json::from_str::<Value>(&result).map_err(|_|CatalogError::StateUnavailable)?})
                }
                Some((_, _, None, 0)) if op == "acp.submission.begin" => {
                    // 只切换发送状态，始终保留原指纹；安全重试也不能换正文或任务。
                    tx.execute("UPDATE native_acp_submissions SET reserved=1 WHERE project_id=? AND submission_key=?",params![project,key]).map_err(db_error)?;
                    json!({"status":"reserved"})
                }
                Some((_, _, None, 0)) => json!({"status":"available"}),
                Some(_) => json!({"status":"unknown"}),
                None if op == "acp.submission.read" => json!({"status":"available"}),
                None => {
                    let recovering = op == "acp.submission.recover";
                    if recovering {
                        let source = string(p, "sourceKey")?;
                        if source.trim().is_empty() || source.len() > 128 || source == key {
                            return Err(CatalogError::InvalidMessage);
                        }
                        // 转交与新键登记一起提交。若容量不足或写入失败，回滚后原键仍可安全重试。
                        let transferred = tx.execute(
                            "UPDATE native_acp_submissions SET reserved=1
                             WHERE project_id=? AND submission_key=? AND task_id=? AND result_json IS NULL AND reserved=0",
                            params![project, source, task],
                        ).map_err(db_error)?;
                        if transferred == 0 {
                            return Ok(json!({"status":"unknown"}));
                        }
                    }
                    // 只淘汰七天前的完成项；未知状态永久保留，不能因容量回收再次发送。
                    tx.execute("DELETE FROM native_acp_submissions WHERE result_json IS NOT NULL AND updated_at<?",[now-7*24*60*60*1000]).map_err(db_error)?;
                    let count: i64 = tx
                        .query_row("SELECT COUNT(*) FROM native_acp_submissions", [], |row| {
                            row.get(0)
                        })
                        .map_err(db_error)?;
                    if count >= 10_000 {
                        return Err(CatalogError::StateUnavailable);
                    }
                    tx.execute(
                        "INSERT INTO native_acp_submission_keys VALUES(?)",
                        [submission_digest(project, key)],
                    )
                    .map_err(db_error)?;
                    tx.execute(
                        "INSERT INTO native_acp_submissions(project_id,submission_key,task_id,fingerprint,result_json,updated_at,reserved)
                         VALUES(?,?,?,?,NULL,?,?)",
                        params![project, key, task, fingerprint, now, !recovering],
                    ).map_err(db_error)?;
                    // 只在首次占用发送权时保存旧回合设置，重试不能覆盖其他端后改的设置。
                    if !recovering && let Some(options) = p.get("turnOptions") {
                        super::settings::write_task(&tx, p, options)?;
                    }
                    json!({"status":if recovering {"available"}else{"reserved"}})
                }
            }
        }
        "acp.submission.complete" => {
            if current.is_none() || !p["result"].is_object() {
                return Err(CatalogError::InvalidMessage);
            }
            let result =
                serde_json::to_string(&p["result"]).map_err(|_| CatalogError::InvalidMessage)?;
            // 重复收尾只核对原结果，不能把原字节数再计一次。新增时通过部分索引
            // 统计已完成回执，避免每一轮都把历史正文读出来。
            if let Some((_, _, Some(stored), _)) = current {
                if stored != result {
                    return Ok(json!({"status":"conflict"}));
                }
            } else {
                let bytes: i64 = tx
                    .query_row(
                        "SELECT COALESCE(SUM(length(CAST(result_json AS BLOB))),0)
                         FROM native_acp_submissions WHERE result_json IS NOT NULL",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(db_error)?;
                if result.len() > 8 * 1024 * 1024 || bytes + result.len() as i64 > 64 * 1024 * 1024
                {
                    return Err(CatalogError::StateUnavailable);
                }
                tx.execute("UPDATE native_acp_submissions SET result_json=?,updated_at=? WHERE project_id=? AND submission_key=?",params![result,now,project,key]).map_err(db_error)?;
            }
            json!({"status":"completed"})
        }
        _ => return Err(CatalogError::InvalidMessage),
    };
    tx.commit().map_err(db_error)?;
    Ok(response)
}

/// 只接受宿主协议中的确定性未提交原因，断线、超时和未知错误均保留原占用。
pub fn confirmed_not_submitted(message: &str) -> bool {
    matches!(
        message,
        "ACP_HOST_PROMPT_NOT_SUBMITTED"
            | "CODEX_HOME_MISSING"
            | "CODEX_HOME_INACCESSIBLE"
            | "CODEX_CONFIG_INVALID"
            | "ACP_COMMAND_NOT_FOUND"
            | "ACP_COMMAND_DENIED"
            | "ACP_AGENT_START_FAILED"
            | "ACP_MODEL_UNAVAILABLE"
            | "ACP_PROJECT_CAPACITY"
    )
}

#[cfg(test)]
mod recovery_tests {
    use super::*;
    fn fixture() -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE managed_tasks(id TEXT PRIMARY KEY);")
            .unwrap();
        let tx = db.transaction().unwrap();
        initialize(&tx).unwrap();
        tx.commit().unwrap();
        db
    }
    fn request(key: &str) -> Value {
        json!({"projectId":"p","taskId":"t","key":key,"fingerprint":format!("fp-{key}")})
    }
    #[test]
    fn migration_should_preserve_project_keys_across_interruption_and_expiry() {
        let mut db = fixture();
        let mut old = request("old");
        execute(&mut db, "acp.submission.begin", &old).unwrap();
        old["result"] = json!({"id":"accepted"});
        execute(&mut db, "acp.submission.complete", &old).unwrap();
        db.execute_batch(
            "DROP TABLE native_acp_submission_keys;
            UPDATE native_acp_submissions SET updated_at=1;",
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        initialize(&tx).unwrap();
        tx.rollback().unwrap();
        assert!(!db.table_exists(None, "native_acp_submission_keys").unwrap());
        let tx = db.transaction().unwrap();
        initialize(&tx).unwrap();
        tx.commit().unwrap();
        execute(&mut db, "acp.submission.begin", &request("new")).unwrap();
        let gone: bool = db.query_row("SELECT NOT EXISTS(SELECT 1 FROM native_acp_submissions WHERE submission_key='old')", [], |row| row.get(0)).unwrap();
        assert!(gone);
        for op in ["acp.submission.read", "acp.submission.begin"] {
            assert_eq!(execute(&mut db, op, &old).unwrap()["status"], "conflict");
        }
        old["projectId"] = json!("other");
        assert_eq!(
            execute(&mut db, "acp.submission.begin", &old).unwrap()["status"],
            "reserved"
        );
    }

    #[test]
    fn recovery_should_transfer_only_known_unsubmitted_identity() {
        let mut db = fixture();
        let old = request("old");
        execute(&mut db, "acp.submission.begin", &old).unwrap();
        execute(&mut db, "acp.submission.retry", &old).unwrap();
        let mut next = request("next");
        next["sourceKey"] = json!("old");
        db.execute_batch(
            "CREATE TRIGGER interrupt BEFORE INSERT ON native_acp_submission_keys
            BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
        )
        .unwrap();
        assert!(execute(&mut db, "acp.submission.recover", &next).is_err());
        db.execute_batch("DROP TRIGGER interrupt;").unwrap();
        assert_eq!(
            execute(&mut db, "acp.submission.recover", &next).unwrap()["status"],
            "available"
        );
        assert_eq!(
            execute(&mut db, "acp.submission.read", &old).unwrap()["status"],
            "unknown"
        );
        assert_eq!(
            execute(&mut db, "acp.submission.begin", &next).unwrap()["status"],
            "reserved"
        );
        let mut competing = request("competing");
        competing["sourceKey"] = json!("old");
        assert_eq!(
            execute(&mut db, "acp.submission.recover", &competing).unwrap()["status"],
            "unknown"
        );
    }
    #[test]
    fn recovery_should_reject_unknown_result_or_other_task() {
        let mut db = fixture();
        let old = request("old");
        execute(&mut db, "acp.submission.begin", &old).unwrap();
        let mut next = request("next");
        next["sourceKey"] = json!("old");
        assert_eq!(
            execute(&mut db, "acp.submission.recover", &next).unwrap()["status"],
            "unknown"
        );
        execute(&mut db, "acp.submission.retry", &old).unwrap();
        next["taskId"] = json!("other");
        assert_eq!(
            execute(&mut db, "acp.submission.recover", &next).unwrap()["status"],
            "unknown"
        );
    }
}
