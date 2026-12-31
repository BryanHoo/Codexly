use super::*;
use rusqlite::{TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[derive(Default)]
pub struct Discovery {
    pub groups: Vec<Value>,
    pub items: HashMap<String, String>,
    pub closed: HashSet<String>,
}

// 旧桌面偏好同时记过 itemId 和 [回合,问题签名,序号]。只在导入时把后者换成库内稳定 ID，
// 两种旧标识最终都通过同一个 SQL 状态转换关闭，不能覆盖已经确认或投递结果未知的回答。
#[derive(Default)]
pub struct Legacy(HashMap<String, HashSet<String>>);
impl Legacy {
    pub fn read(preferences: std::collections::BTreeMap<String, String>) -> Self {
        let mut result = Self::default();
        for (key, value) in preferences {
            let Some(scope) = key
                .strip_prefix("codeagent:async-questions:sent:v1:")
                .or_else(|| key.strip_prefix("codeagent:async-questions:dismissed:v1:"))
            else {
                continue;
            };
            let Ok(ids) = serde_json::from_str::<Vec<String>>(&value) else {
                continue;
            };
            let entry = result.0.entry(scope.to_owned()).or_default();
            for id in ids {
                if let Ok((turn, signature, index)) =
                    serde_json::from_str::<(String, String, usize)>(&id)
                {
                    entry.insert(group_id(&turn, &signature, index));
                } else {
                    entry.insert(id);
                }
            }
        }
        result
    }
    pub fn restore(&self, project: &str, task: &str, found: &mut Discovery) {
        if let Some(closed) = self.0.get(&json!([project, task]).to_string()) {
            for group in &found.groups {
                let Some(id) = group["id"].as_str() else {
                    continue;
                };
                if closed.contains(id)
                    || found
                        .items
                        .get(id)
                        .is_some_and(|item| closed.contains(item))
                {
                    found.closed.insert(id.to_owned());
                }
            }
        }
    }
}

fn group_id(turn: &str, signature: &str, index: usize) -> String {
    crate::encoding::encode_lower_hex(Sha256::digest(json!([turn, signature, index]).to_string()))
}

pub fn collect(turns: &[Value]) -> Result<Discovery, CatalogError> {
    // 旧库身份由 JS JSON.stringify 计算，必须保留 title、options 的序列化顺序。
    #[derive(serde::Serialize)]
    struct Question<'a> {
        title: &'a str,
        options: &'a Value,
    }
    let mut result = Discovery::default();
    let mut pending: Vec<(String, Vec<String>)> = Vec::new();
    for turn in turns {
        let mut seen = HashMap::new();
        for item in turn["items"].as_array().into_iter().flatten() {
            if item["type"] == "message"
                && item["role"] == "user"
                && let Some(text) = item["text"].as_str()
                && let Some(index) = pending.iter().rposition(|(_, titles)| {
                    crate::task_activity::async_questions::matches_answer(titles, text)
                })
            {
                result.closed.insert(pending.remove(index).0);
            }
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
            if let Some(item) = item["id"].as_str() {
                result.items.insert(id.clone(), item.to_owned());
            }
            pending.push((
                id.clone(),
                questions.iter().map(|q| q.title.to_owned()).collect(),
            ));
            result.groups.push(json!({"id":id,"turnId":turn["id"],"questions":questions,"createdAt":turn["startedAt"].as_str().unwrap_or("1970-01-01T00:00:00.000Z"),"status":"pending"}));
        }
    }
    Ok(result)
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
    let dismiss = p["dismiss"].as_array().filter(|ids| !ids.is_empty());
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
    // 当前历史中的问题即使在本回合结束后仍可回答；回滚后已不存在的问题不再展示。
    let visible: HashSet<_> = groups.iter().filter_map(|g| g["id"].as_str()).collect();
    let mut data = Vec::new();
    if !visible.is_empty() {
        let mut query=db.prepare_cached("SELECT record_json FROM async_questions WHERE project_id=? AND task_id=? AND status IN ('pending','answering') ORDER BY json_extract(record_json,'$.group.createdAt'),rowid").map_err(db_error)?;
        for row in query
            .query_map([project, task], |r| r.get::<_, String>(0))
            .map_err(db_error)?
        {
            let mut record: Value = serde_json::from_str(&row.map_err(db_error)?)
                .map_err(|_| CatalogError::StateUnavailable)?;
            if record["group"]["id"]
                .as_str()
                .is_some_and(|id| visible.contains(id))
            {
                data.push(record["group"].take());
            }
        }
    }
    Ok(json!({"data":data}))
}

#[test]
fn discovery_keeps_web_identity_and_duplicate_order() {
    let item = json!({"role":"assistant","type":"message","questions":[{"title":"继续？","options":null}]});
    let groups = collect(&[json!({"id":"t","items":[item,item]})])
        .unwrap()
        .groups;
    assert_eq!(
        groups[0]["id"],
        group_id("t", r#"[{"title":"继续？","options":null}]"#, 0)
    );
    assert_ne!(groups[0]["id"], groups[1]["id"]);
}

#[test]
fn question_sync_keeps_idle_prompts_and_consumes_only_the_complete_reply() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE async_questions(project_id TEXT,task_id TEXT,id TEXT,status TEXT,record_json TEXT,PRIMARY KEY(project_id,task_id,id));").unwrap();
    let q = json!({"id":"q1","role":"assistant","type":"message","questions":[{"title":" 第一","options":null},{"title":"第二","options":null}]});
    let item = |text: &str| json!({"type":"message","role":"user","text":text});
    let mut sync = |items: Value| {
        let groups = collect(&[json!({"id":"t","status":"completed","items":items})]).unwrap();
        execute(&mut db,"question.sync",&json!({"projectId":"p","taskId":"task","dismiss":groups.closed,"groups":groups.groups})).unwrap()["data"].take()
    };
    let data = sync(json!([q, item("第一\n回答")]));
    assert_eq!(data.as_array().unwrap().len(), 1);
    assert_eq!(sync(json!([q, q, item("第一\n回答\n\n第二\n答复")])), data);
}

#[test]
fn legacy_marker_only_closes_its_own_question_and_task() {
    let q = json!({"id":"rebuilt","role":"assistant","type":"message","questions":[{"title":"A","options":null}]});
    let signature = r#"[{"title":"A","options":null}]"#;
    let mut found = collect(&[json!({"id":"t","items":[q,q]})]).unwrap();
    let legacy = Legacy::read(std::collections::BTreeMap::from([(
        format!(
            "codeagent:async-questions:dismissed:v1:{}",
            json!(["p", "task"])
        ),
        json!([json!(["t", signature, 0]).to_string(), "old-id"]).to_string(),
    )]));
    legacy.restore("p", "other", &mut found);
    assert!(found.closed.is_empty());
    legacy.restore("p", "task", &mut found);
    assert_eq!(found.closed, HashSet::from([group_id("t", signature, 0)]));
}
