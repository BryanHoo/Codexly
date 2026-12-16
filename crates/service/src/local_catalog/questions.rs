use super::*;
use rusqlite::{TransactionBehavior, params};
use sha2::{Digest, Sha256};

fn group_id(turn: &str, signature: &str, index: usize) -> String {
    crate::encoding::encode_lower_hex(Sha256::digest(json!([turn, signature, index]).to_string()))
}

pub fn collect(turns: &[Value]) -> Result<Vec<Value>, CatalogError> {
    // 旧库身份由 JS JSON.stringify 计算，必须保留 title、options 的序列化顺序。
    #[derive(serde::Serialize)]
    struct Question<'a> {
        title: &'a str,
        options: &'a Value,
    }
    let mut groups = Vec::new();
    for turn in turns {
        let mut seen = HashMap::new();
        for item in turn["items"].as_array().into_iter().flatten() {
            if item["type"] != "message" || item["role"] != "assistant" {
                continue;
            }
            let Some(items) = item["questions"].as_array().filter(|q| !q.is_empty()) else {
                continue;
            };
            let mut questions = Vec::with_capacity(items.len());
            for q in items {
                questions.push(Question {
                    title: string(q, "title")?,
                    options: &q["options"],
                });
            }
            let signature =
                serde_json::to_string(&questions).map_err(|_| CatalogError::InvalidMessage)?;
            let occurrence = seen.entry(signature.clone()).or_insert(0);
            let id = group_id(string(turn, "id")?, &signature, *occurrence);
            *occurrence += 1;
            groups.push(json!({"id":id,"turnId":turn["id"],"questions":questions,"createdAt":turn["startedAt"].as_str().unwrap_or("1970-01-01T00:00:00.000Z"),"status":"pending"}));
        }
    }
    Ok(groups)
}

pub(super) fn execute(db: &mut Connection, op: &str, p: &Value) -> Result<Value, CatalogError> {
    let project = string(p, "projectId")?;
    let task = string(p, "taskId")?;
    if op == "question.update" {
        let record = &p["record"];
        let group = &record["group"];
        // 先持久占用再投递。其他进程不能覆盖回答中的记录，结果不确定时禁止自动重发。
        let updated=db.execute("UPDATE async_questions SET status=?,record_json=? WHERE project_id=? AND task_id=? AND id=? AND status=?",
            params![string(group,"status")?,record.to_string(),project,task,string(group,"id")?,string(p,"expected")?]).map_err(db_error)?;
        return Ok(json!(updated == 1));
    }
    if op == "question.read" {
        let row = db
            .query_row(
                "SELECT record_json FROM async_questions WHERE project_id=? AND task_id=? AND id=?",
                params![project, task, string(p, "id")?],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(db_error)?;
        return row
            .map(|s| serde_json::from_str(&s).map_err(|_| CatalogError::StateUnavailable))
            .transpose()
            .map(|v| v.unwrap_or(Value::Null));
    }
    let groups = p["groups"].as_array().ok_or(CatalogError::InvalidMessage)?;
    let dismiss = p["dismiss"].as_array();
    if !groups.is_empty() || dismiss.is_some() {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        for group in groups {
            tx.execute("INSERT OR IGNORE INTO async_questions(project_id,task_id,id,status,record_json) VALUES(?,?,?,'pending',?)",
                params![project,task,string(group,"id")?,json!({"group":group}).to_string()]).map_err(db_error)?;
        }
        if tx
            .query_row(
                "SELECT COUNT(*) FROM async_questions WHERE project_id=? AND task_id=?",
                [project, task],
                |r| r.get::<_, i64>(0),
            )
            .map_err(db_error)?
            > 10000
        {
            return Err(CatalogError::StateUnavailable);
        }
        if let Some(ids) = dismiss {
            tx.execute("UPDATE async_questions SET status='dismissed',record_json=json_set(record_json,'$.group.status','dismissed') WHERE project_id=? AND task_id=? AND status='pending' AND id IN (SELECT value FROM json_each(?))",params![project,task,json!(ids).to_string()]).map_err(db_error)?;
        }
        tx.commit().map_err(db_error)?;
    }
    let running = p["running"]
        .as_array()
        .ok_or(CatalogError::InvalidMessage)?;
    let mut data = Vec::new();
    if !running.is_empty() {
        let mut query=db.prepare_cached("SELECT record_json FROM async_questions WHERE project_id=? AND task_id=? AND status IN ('pending','answering') ORDER BY json_extract(record_json,'$.group.createdAt'),rowid").map_err(db_error)?;
        for row in query
            .query_map([project, task], |r| r.get::<_, String>(0))
            .map_err(db_error)?
        {
            let mut record: Value = serde_json::from_str(&row.map_err(db_error)?)
                .map_err(|_| CatalogError::StateUnavailable)?;
            if running.contains(&record["group"]["turnId"]) {
                data.push(record["group"].take());
            }
        }
    }
    Ok(json!({"data":data}))
}

#[test]
fn discovery_keeps_web_identity_and_duplicate_order() {
    let item = json!({"role":"assistant","type":"message","questions":[{"title":"继续？","options":null}]});
    let groups = collect(&[json!({"id":"t","items":[item,item]})]).unwrap();
    assert_eq!(
        groups[0]["id"],
        group_id("t", r#"[{"title":"继续？","options":null}]"#, 0)
    );
    assert_ne!(groups[0]["id"], groups[1]["id"]);
}
