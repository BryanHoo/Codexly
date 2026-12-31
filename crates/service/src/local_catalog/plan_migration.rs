//! 旧库按入口划分计划，计划 ID 和运行 ID 都只在各自分区唯一。
//! 只在 Daemon 独占宿主后合并一次，运行时沿用现有 SQL 的 web 存储键，客户端不参与选区。
use super::{CatalogError, LocalCatalog, db_error};
use crate::encoding::encode_lower_hex;
use rusqlite::{Connection, TransactionBehavior, params};
use sha2::{Digest, Sha256};

// 旧桌面在投递前就把运行标为 unknown。仅确认已落盘且有非空回合 ID 的结果，
// 不将缺少回执的任务退回 claimed，也不能依赖合并后的新 ID 推断旧投递身份。
fn recover(db: &Connection) -> rusqlite::Result<()> {
    let mut stmt = db.prepare(
        "SELECT schedule_id,run_id,json_extract(definition_json,'$.projectId')
         FROM acp_plan_runs WHERE source='desktop' AND status='unknown'",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let run: String = row.get(1)?;
        let project: String = row.get(2)?;
        let key = format!(
            "acp-plan:desktop:{}",
            encode_lower_hex(Sha256::digest(serde_json::json!([id, run]).to_string()))
        );
        let mut digest = Sha256::new();
        digest.update((project.len() as u64).to_be_bytes());
        digest.update(project.as_bytes());
        digest.update(key.as_bytes());
        let task = format!("acp-{}", encode_lower_hex(digest.finalize()));
        db.execute(
            "INSERT INTO acp_plan_completions(source,schedule_id,run_id,project_id,status,task_id,error)
             SELECT 'desktop',?1,?2,?3,'started',?4,NULL FROM native_acp_submissions
             WHERE project_id=?3 AND task_id=?4 AND submission_key=?5 AND json_valid(result_json)
               AND json_type(result_json,'$.id')='text' AND length(json_extract(result_json,'$.id'))>0
             ON CONFLICT DO NOTHING",
            params![id, run, project, task, key],
        )?;
        db.execute(
            "UPDATE acp_plan_runs SET task_id=?1 WHERE source='desktop' AND run_id=?2 AND task_id IS NULL
             AND EXISTS(SELECT 1 FROM managed_tasks WHERE id=?1 AND COALESCE(project_id,'temporary')=?3)",
            params![task,run,project],
        )?;
    }
    Ok(())
}

fn migrate(db: &mut Connection) -> rusqlite::Result<()> {
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM acp_scheduled_plans WHERE source='desktop')
             OR EXISTS(SELECT 1 FROM acp_plan_resources WHERE source='desktop')",
        [],
        |r| r.get(0),
    )? {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    recover(&tx)?;
    // 仅冲突的 ID 分配新值。所有引用和资源绑定在同一事务更新，任一约束失败整体回滚。
    // 索引由定义表的更新触发器重建。附件分块按 token 寻址，无需复制大文件。
    tx.execute_batch(
        "PRAGMA defer_foreign_keys=ON;
         CREATE TEMP TABLE plan_ids(old TEXT PRIMARY KEY, id TEXT UNIQUE) STRICT;
         INSERT INTO plan_ids
         SELECT d.schedule_id, CASE WHEN w.schedule_id IS NULL THEN d.schedule_id ELSE lower(hex(randomblob(16))) END
         FROM acp_scheduled_plans d LEFT JOIN acp_scheduled_plans w
           ON w.source='web' AND w.schedule_id=d.schedule_id WHERE d.source='desktop';
         CREATE TEMP TABLE run_ids(old TEXT PRIMARY KEY, id TEXT UNIQUE) STRICT;
         INSERT INTO run_ids
         SELECT d.run_id, CASE WHEN w.run_id IS NULL THEN d.run_id ELSE lower(hex(randomblob(16))) END
         FROM acp_plan_runs d LEFT JOIN acp_plan_runs w
           ON w.source='web' AND w.run_id=d.run_id WHERE d.source='desktop';
         UPDATE acp_plan_completions SET source='web',
           schedule_id=(SELECT id FROM plan_ids WHERE old=schedule_id),
           run_id=(SELECT id FROM run_ids WHERE old=run_id) WHERE source='desktop';
         UPDATE acp_plan_runs SET source='web',
           schedule_id=(SELECT id FROM plan_ids WHERE old=schedule_id),
           run_id=(SELECT id FROM run_ids WHERE old=run_id) WHERE source='desktop';
         UPDATE acp_plan_state SET source='web',
           schedule_id=(SELECT id FROM plan_ids WHERE old=schedule_id) WHERE source='desktop';
         UPDATE acp_plan_resources SET source='web',
           schedule_id=COALESCE((SELECT id FROM plan_ids WHERE old=schedule_id),schedule_id),
           bound_source=CASE WHEN bound_source IS NOT NULL THEN 'web' END,
           bound_schedule_id=(SELECT id FROM plan_ids WHERE old=bound_schedule_id) WHERE source='desktop';
         DELETE FROM acp_plan_index WHERE source='desktop';
         UPDATE acp_scheduled_plans SET source='web',
           schedule_id=(SELECT id FROM plan_ids WHERE old=schedule_id) WHERE source='desktop';
         DROP TABLE plan_ids;
         DROP TABLE run_ids;",
    )?;
    tx.commit()
}

impl LocalCatalog {
    pub fn unify_plans(&self) -> Result<(), CatalogError> {
        self.with_database(|db| migrate(db).map_err(db_error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[tokio::test]
    async fn failed_upgrade_rolls_back_and_retry_preserves_chunks_and_confirmed_launches() {
        let app = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(app.path()).unwrap();
        let mut definition: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/acp-scheduled-plan-definition.json"
        ))
        .unwrap();
        definition["enabled"] = json!(true);
        definition["prompt"]["attachments"] = json!([{"id":"file"}]);
        let mut key = json!({"source":"desktop","scheduleId":"plan","projectId":"p","token":"ref"});
        let mut begin = key.clone();
        begin["attachment"] =
            json!({"id":"file","name":"test","kind":"file","size":3,"mediaType":"x"});
        store.call("acp.resource.begin", begin).await.unwrap();
        store
            .append_plan_resource(key.clone(), 0, vec![1, 2, 3])
            .await
            .unwrap();
        store.call("acp.resource.seal", key.clone()).await.unwrap();
        store.call("acp.plan.commit",json!({"source":"desktop","scheduleId":"plan","definition":definition,"resources":["ref"],"expectedRevision":0,"expectedStateRevision":0,"nextRunAt":1})).await.unwrap();
        store.call("acp.plan.claim",json!({"source":"desktop","scheduleId":"plan","runId":"run","expectedRevision":1,"expectedStateRevision":1,"now":1,"nextRunAt":null})).await.unwrap();
        store.call("acp.plan.finish",json!({"source":"desktop","scheduleId":"plan","runId":"run","expectedStatus":"claimed","status":"unknown","error":"pending","taskId":null})).await.unwrap();
        // 固定旧二进制使用的键，测试不能跟随迁移实现一起改变指纹。
        let task = "acp-1190964e1179915f34cc7b2b3822e4d07f0b6d3e4f82c93b2e7ba31f0535193a";
        let mut receipt = json!({"projectId":"p","taskId":task,"key":"acp-plan:desktop:3a81072440ee7e3d3dc27b3c3f0343a6a71c0da08541bae8efe80d21ad49178a","fingerprint":"v1"});
        store
            .call("acp.submission.begin", receipt.clone())
            .await
            .unwrap();
        receipt["result"] = json!({"id":"turn"});
        store
            .call("acp.submission.complete", receipt)
            .await
            .unwrap();
        let db = Connection::open(&store.path).unwrap();
        db.execute_batch("CREATE TRIGGER abort_merge BEFORE UPDATE ON acp_scheduled_plans BEGIN SELECT RAISE(ABORT,'failed'); END;").unwrap();
        assert!(store.unify_plans().is_err());
        assert_eq!(
            db.query_row("SELECT source FROM acp_plan_runs", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "desktop"
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM acp_plan_completions", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER abort_merge").unwrap();
        store.unify_plans().unwrap();
        store.unify_plans().unwrap();
        key["source"] = json!("web");
        key["expectedRevision"] = json!(1);
        assert_eq!(
            store.read_plan_resource_chunk(key, 0).await.unwrap(),
            Some(vec![1, 2, 3])
        );
        let intent = store
            .call(
                "acp.plan.completion.read",
                json!({"source":"web","scheduleId":"plan","runId":"run"}),
            )
            .await
            .unwrap();
        assert_eq!(intent["status"], "started");
        assert_eq!(intent["taskId"], task);
        assert!(
            !db.prepare("PRAGMA foreign_key_check")
                .unwrap()
                .exists([])
                .unwrap()
        );
    }
}
