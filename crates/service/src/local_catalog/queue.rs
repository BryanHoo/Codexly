//! 每个任务一行有界队列。所有变更都在同一个 SQLite 写事务中读取并校验当前状态。
use super::*;
use rusqlite::{TransactionBehavior, params};
use sha2::{Digest, Sha256};

pub(super) fn initialize(db: &Connection) -> Result<(), CatalogError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS native_acp_queues(
        task_id TEXT PRIMARY KEY REFERENCES managed_tasks(id) ON DELETE CASCADE,
        records TEXT NOT NULL CHECK(json_valid(records))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS native_acp_queue_receipts(
        task_id TEXT NOT NULL REFERENCES managed_tasks(id) ON DELETE CASCADE,
        message_key BLOB NOT NULL, fingerprint TEXT, entry_id TEXT NOT NULL,
        attachments TEXT CHECK(json_valid(attachments)), PRIMARY KEY(task_id,message_key)
    ) STRICT, WITHOUT ROWID;",
    )
    .map_err(db_error)
}

// 旧 Web 版本可能尚未创建队列表。导入保留执行标记，结果未知的条目不能再次投递。
fn legacy(db: &Connection, project: &str, task: &str) -> Result<Vec<Value>, CatalogError> {
    // 数据库迁移版本 22 至 25 的 task_queue 没有执行标记列。即使队列为空，SQLite 也会在预编译时拒绝引用缺失列。
    // 无表时聚合返回 NULL；有列时必须保留执行状态，避免重复投递。
    let has_execution: Option<bool> = db
        .query_row(
            "SELECT max(name = 'execution_json') FROM pragma_table_info('task_queue')",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    let execution = match has_execution {
        None => return Ok(vec![]),
        Some(false) => "NULL",
        Some(true) => "json(execution_json)",
    };
    let mut query = db
        .prepare(&format!(
            "SELECT json_object('projectId',project_id,'taskId',task_id,
             'clientUserMessageId',client_user_message_id,'id',id,'input',json(input_json),
             'status',status,'execution',{execution})
             FROM task_queue WHERE project_id=? AND task_id=? ORDER BY position LIMIT 129"
        ))
        .map_err(db_error)?;
    let rows = query
        .query_map([project, task], |row| row.get::<_, String>(0))
        .map_err(db_error)?;
    rows.map(|row| {
        let mut record: Value = serde_json::from_str(&row.map_err(db_error)?)
            .map_err(|_| CatalogError::InvalidMessage)?;
        if record["execution"].is_null() {
            record
                .as_object_mut()
                .ok_or(CatalogError::InvalidMessage)?
                .remove("execution");
        }
        Ok(record)
    })
    .collect()
}

// 回执跟随任务删除。只保留请求摘要与已公开的附件元数据，正文由指纹匹配后的重试提供。
// 删除或交付会回收附件文件，读取回执绝不重新授权这些引用。
fn receipt(
    db: &Connection,
    task: &str,
    message: &str,
    fingerprint: &str,
    text: &Value,
) -> Result<Value, CatalogError> {
    let saved: Option<(Option<String>, String, Option<String>)> = db
        .query_row(
            "SELECT fingerprint,entry_id,attachments FROM native_acp_queue_receipts
             WHERE task_id=? AND message_key=?",
            params![task, &Sha256::digest(message.as_bytes())[..]],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(db_error)?;
    let Some((previous, id, files)) = saved else {
        return Ok(Value::Null);
    };
    if previous.as_deref() != Some(fingerprint) {
        return Ok(json!({"messageConflict":true}));
    }
    let attachments: Value = serde_json::from_str(files.as_deref().unwrap_or("[]"))
        .map_err(|_| CatalogError::StateUnavailable)?;
    Ok(
        json!({"queueReplay":{"id":id,"text":text,"attachments":attachments,"skills":[],"status":"queued","revision":1,"clientUserMessageId":message}}),
    )
}

pub(super) fn execute(db: &mut Connection, p: &Value) -> Result<Value, CatalogError> {
    let invalid = CatalogError::InvalidMessage;
    let project = string(p, "projectId")?;
    let task = string(p, "taskId")?;
    let action = string(p, "action")?;
    let read = matches!(action, "list" | "next" | "receipt");
    let tx = db
        .transaction_with_behavior(if read {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        })
        .map_err(db_error)?;
    let raw:Option<String>=tx.query_row("SELECT q.records FROM managed_tasks t LEFT JOIN native_acp_queues q ON t.id=q.task_id WHERE t.id=? AND COALESCE(t.project_id,'temporary')=?", [task,project],|r|r.get(0)).optional().map_err(db_error)?.ok_or(CatalogError::InvalidMessage)?;
    if action == "receipt" {
        return receipt(
            &tx,
            task,
            string(p, "clientUserMessageId")?,
            string(p, "fingerprint")?,
            &p["text"],
        );
    }
    let mut rows: Vec<Value> = match raw {
        Some(raw) => serde_json::from_str(&raw).map_err(|_| CatalogError::StateUnavailable)?,
        None => {
            // 初次读取需经宿主的共享 Schema 校验两套旧数据。导入事务内重读，避免覆盖并发的新队列。
            let previous = legacy(&tx, project, task)?;
            if action != "import" {
                return Ok(json!({"legacy":previous}));
            }
            if p["web"] != json!(previous) {
                return Err(invalid);
            }
            let mut combined = previous;
            for item in p["desktop"]
                .as_array()
                .ok_or(CatalogError::InvalidMessage)?
            {
                if let Some(old) = combined.iter().find(|old| {
                    old["id"] == item["id"]
                        || old["clientUserMessageId"] == item["clientUserMessageId"]
                }) {
                    if old != item {
                        return Err(invalid);
                    }
                } else {
                    combined.push(item.clone())
                }
            }
            combined
        }
    };
    if action == "next" {
        // 已接受的消息先完成清理，即使等待期间队列被重排，也不能先投递另一条。
        // 未决消息必须交给原宿主恢复。领取时还会在写事务中再次核对顺序和正文。
        let pending = rows.iter().position(|r| r.get("execution").is_some());
        return Ok(match pending {
            Some(i) => rows.swap_remove(i),
            None if rows.first().is_some_and(|r| r["status"] == "queued") => rows.swap_remove(0),
            _ => Value::Null,
        });
    }
    if read {
        return Ok(Value::Array(rows));
    }
    let pos = rows.iter().position(|r| r["id"] == p["id"]);
    // 版本从旧记录的 1 开始。写入、撤销和领取都在同一事务中比较，拒绝基于过期页面操作。
    let revision = pos.and_then(|i| rows[i]["revision"].as_u64()).unwrap_or(1);
    if let Some(expected) = p.get("expectedRevision")
        && (pos.is_none() || expected.as_u64() != Some(revision))
    {
        return Ok(if action == "execution" {
            json!(false)
        } else {
            json!({"queueConflict":true})
        });
    }
    let result = match action {
        "import" => Value::Null,
        "add" => {
            let item = &p["record"];
            let message = string(item, "clientUserMessageId")?;
            let fingerprint = string(p, "fingerprint")?;
            if item.get("execution").is_some()
                || fingerprint.len() != 64
                || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(invalid);
            }
            // 在持有写锁时检查并登记，与下方入队一起提交。不同连接同时重试只能成功写入一次。
            let saved = receipt(&tx, task, message, fingerprint, &item["input"]["text"])?;
            if !saved.is_null() {
                return Ok(saved);
            }
            if rows.iter().any(|row| row["clientUserMessageId"] == message) {
                // 升级前在队的记录没有原始上传指纹，不能按猜测匹配已经编辑过的内容。
                return Ok(json!({"messageConflict":true}));
            }
            tx.execute(
                "INSERT INTO native_acp_queue_receipts
                 (task_id,message_key,fingerprint,entry_id,attachments) VALUES(?,?,?,?,?)",
                params![
                    task,
                    &Sha256::digest(message.as_bytes())[..],
                    fingerprint,
                    string(item, "id")?,
                    p.get("publicFiles").map(Value::to_string)
                ],
            )
            .map_err(db_error)?;
            rows.push(item.clone());
            item.clone()
        }
        "delete" => {
            let Some(i) = pos else {
                return Ok(json!(false));
            };
            let removed = rows.remove(i);
            // 旧版记录也要留下已消费标记，不能在升级后通过迟到重试复活。
            tx.execute(
                "INSERT OR IGNORE INTO native_acp_queue_receipts(task_id,message_key,entry_id)
                 VALUES(?,?,?)",
                params![
                    task,
                    &Sha256::digest(string(&removed, "clientUserMessageId")?.as_bytes())[..],
                    string(&removed, "id")?
                ],
            )
            .map_err(db_error)?;
            json!(true)
        }
        "update" => {
            let Some(i) = pos else { return Ok(Value::Null) };
            // 新宿主保留附件时必须再次核对输入，不能重新引入另一端刚删除的引用。
            if rows[i].get("execution").is_some()
                || p.get("expectedInput")
                    .is_some_and(|v| *v != rows[i]["input"])
            {
                return Ok(Value::Null);
            }
            if revision >= 9_007_199_254_740_991 {
                return Err(invalid);
            }
            rows[i]["revision"] = json!(revision + 1);
            rows[i]["input"] = p["input"].clone();
            rows[i]["status"] = p["status"].clone();
            rows[i].clone()
        }
        "reorder" => {
            let ids = p["ids"].as_array().ok_or(CatalogError::InvalidMessage)?;
            // 比较客户端移动前的完整顺序，避免把另一端刚交换的项目移回原位。
            if let Some(expected) = p.get("expectedIds")
                && expected
                    .as_array()
                    .ok_or(CatalogError::InvalidMessage)?
                    .iter()
                    .ne(rows.iter().map(|r| &r["id"]))
            {
                return Ok(json!({"queueConflict":true}));
            }
            if ids.len() != rows.len() {
                return Err(invalid);
            }
            let mut entries: HashMap<String, Value> = rows
                .into_iter()
                .map(|r| (r["id"].as_str().unwrap_or_default().to_owned(), r))
                .collect();
            rows = ids
                .iter()
                .map(|id| {
                    id.as_str()
                        .and_then(|id| entries.remove(id))
                        .ok_or(CatalogError::InvalidMessage)
                })
                .collect::<Result<_, _>>()?;
            Value::Null
        }
        "execution" => {
            let Some(i) = pos else {
                return Ok(json!(false));
            };
            let next = p.get("execution").ok_or(CatalogError::InvalidMessage)?;
            let current = &rows[i]["execution"];
            // 领取必须匹配宿主读到的输入，不能把编辑后的新正文当作旧请求发送。
            if next["state"] == "starting" {
                // 自动续发只能领取当前队首。手动发送允许指定消息，但同样不得越过正在编辑的记录。
                if (p["automatic"] == true && i != 0)
                    || rows[..i].iter().any(|entry| entry["status"] == "editing")
                    || !current.is_null()
                    || rows[i]["status"] != "queued"
                    || rows[i]["input"] != p["input"]
                    || rows.iter().any(|r| r.get("execution").is_some())
                {
                    return Ok(json!(false));
                }
            } else if current["state"] != "starting" {
                return Ok(json!(current == next && current["state"] == "started"));
            } else if !next.is_null() && (next["state"] != "started" || !next["turn"].is_object()) {
                return Err(invalid);
            }
            if next.is_null() {
                rows[i]
                    .as_object_mut()
                    .ok_or(CatalogError::InvalidMessage)?
                    .remove("execution");
            } else {
                rows[i]["execution"] = next.clone()
            }
            json!(true)
        }
        _ => return Err(invalid),
    };
    let mut ids = std::collections::HashSet::new();
    for row in &rows {
        if row["projectId"] != project
            || row["taskId"] != task
            || !ids.insert(string(row, "id")?)
            || string(row, "clientUserMessageId")?.is_empty()
            || !matches!(string(row, "status")?, "queued" | "editing")
            || row["input"]["type"] != "prompt"
        {
            return Err(invalid);
        }
    }
    let encoded = serde_json::to_string(&rows).map_err(|_| CatalogError::InvalidMessage)?;
    if rows.len() > 128 || encoded.len() > 2 * 1024 * 1024 {
        return Err(invalid);
    }
    // 空数组也是已迁移标记，防止移除最后一条后又从旧版文件复活。
    tx.execute("INSERT INTO native_acp_queues(task_id,records) VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET records=excluded.records",params![task,encoded]).map_err(db_error)?;
    tx.commit().map_err(db_error)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enqueue_and_receipt_commit_or_roll_back_together() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(root.path()).unwrap();
        store.execute("task.put",&json!({"id":"t","projectId":null,"provider":"codex","title":"任务","cwd":"/tmp","updatedAt":1,"sessionId":null,"archived":false,"pinned":false,"status":"idle"})).unwrap();
        let path = root.path().join(crate::app_data_migration::DATABASE);
        let mut db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        execute(
            &mut db,
            &json!({"projectId":"temporary","taskId":"t","action":"import","web":[],"desktop":[]}),
        )
        .unwrap();
        let mut add = json!({"projectId":"temporary","taskId":"t","action":"add","fingerprint":"a".repeat(64),
            "record":{"projectId":"temporary","taskId":"t","id":"a","clientUserMessageId":"m","status":"invalid",
                      "input":{"type":"prompt","text":"正文","skills":[],"attachments":[]}}});
        // 入队末尾的约束校验失败不能占住消息键。
        assert!(execute(&mut db, &add).is_err());
        add["record"]["status"] = json!("queued");
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let enqueue = |id: &str| {
                let mut conn = Connection::open(&path).unwrap();
                let mut request = add.clone();
                request["record"]["id"] = json!(id);
                barrier.wait();
                execute(&mut conn, &request).unwrap()
            };
            let other = scope.spawn(move || enqueue("b"));
            let mut left = enqueue("a");
            let mut right = other.join().unwrap();
            if left.get("queueReplay").is_some() {
                std::mem::swap(&mut left, &mut right);
            }
            assert!(left["id"].is_string());
            assert_eq!(left["id"], right["queueReplay"]["id"]);
        });
        let list = json!({"action":"list","projectId":"temporary","taskId":"t"});
        assert_eq!(
            execute(&mut db, &list).unwrap().as_array().unwrap().len(),
            1
        );
        db.execute("DELETE FROM managed_tasks WHERE id='t'", [])
            .unwrap();
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM native_acp_queue_receipts",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn migration_and_claim_are_atomic_across_connections() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(root.path()).unwrap();
        store.execute("task.put",&json!({"id":"t","projectId":null,"provider":"codex","title":"任务","cwd":"/tmp","updatedAt":1,"sessionId":null,"archived":false,"pinned":false,"status":"idle"})).unwrap();
        let path = root.path().join(crate::app_data_migration::DATABASE);
        let mut db = Connection::open(&path).unwrap();
        let mut req = json!({"projectId":"temporary","taskId":"t","action":"list"});
        assert_eq!(execute(&mut db, &req).unwrap(), json!({"legacy":[]}));
        db.execute_batch("CREATE TABLE task_queue(project_id TEXT,task_id TEXT,client_user_message_id TEXT,id TEXT,input_json TEXT,status TEXT,position INTEGER);").unwrap();
        assert_eq!(execute(&mut db, &req).unwrap(), json!({"legacy":[]}));

        let input = json!({"type":"prompt","text":"legacy","skills":[],"attachments":[]});
        db.execute(
            "INSERT INTO task_queue VALUES ('temporary','t','a','1',?,'queued',0)",
            [input.to_string()],
        )
        .unwrap();
        let old = execute(&mut db, &req).unwrap();
        assert_eq!(old["legacy"][0]["input"], input);
        assert!(old["legacy"][0].get("execution").is_none());
        db.execute_batch("ALTER TABLE task_queue ADD COLUMN execution_json TEXT;")
            .unwrap();
        let marker = json!({"state":"starting"});
        db.execute(
            "UPDATE task_queue SET execution_json=?",
            [marker.to_string()],
        )
        .unwrap();
        assert_eq!(
            execute(&mut db, &req).unwrap()["legacy"][0]["execution"],
            marker
        );
        db.execute("UPDATE task_queue SET execution_json=NULL", [])
            .unwrap();
        let web = execute(&mut db, &req).unwrap()["legacy"].take();
        assert_eq!(web[0]["input"], input);
        let desktop = json!({"projectId":"temporary","taskId":"t","clientUserMessageId":"b","id":"2","input":input,"status":"queued"});
        let import = json!({"projectId":"temporary","taskId":"t","action":"import","web":web,"desktop":[desktop]});
        execute(&mut db, &import).unwrap();
        assert_eq!(execute(&mut db, &req).unwrap()[1], desktop);
        let edit = json!({"projectId":"temporary","taskId":"t","action":"update","id":"2","expectedInput":{"type":"prompt","text":"stale"},"input":input,"status":"editing"});
        assert_eq!(execute(&mut db, &edit).unwrap(), Value::Null);
        assert_eq!(execute(&mut db, &req).unwrap()[1], desktop);
        req["action"] = json!("reorder");
        req["ids"] = json!(["1", "1"]);
        assert!(execute(&mut db, &req).is_err());
        let mut claim = json!({"projectId":"temporary","taskId":"t","action":"execution","id":"1","execution":{"state":"starting"},"input":input});
        // 另一端在宿主准备附件期间重排，旧队首不能越过新队首自动执行。
        req["ids"] = json!(["2", "1"]);
        execute(&mut db, &req).unwrap();
        let next = json!({"action":"next","projectId":"temporary","taskId":"t"});
        let stale = json!({"projectId":"temporary","taskId":"t","action":"reorder","expectedIds":["1","2"],"ids":["1","2"]});
        assert_eq!(execute(&mut db, &stale).unwrap()["queueConflict"], true);
        assert_eq!(execute(&mut db, &next).unwrap(), desktop);
        claim["automatic"] = json!(true);
        assert_eq!(execute(&mut db, &claim).unwrap(), false);
        req["ids"] = json!(["1", "2"]);
        execute(&mut db, &req).unwrap();
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let race = || {
                let mut connection = Connection::open(&path).unwrap();
                barrier.wait();
                execute(&mut connection, &claim).unwrap()
            };
            let other = scope.spawn(race);
            assert_ne!(race(), other.join().unwrap());
        });
        claim["execution"] = json!({"state":"started","turn":{"id":"accepted"}});
        assert_eq!(execute(&mut db, &claim).unwrap(), true);
        req["ids"] = json!(["2", "1"]);
        execute(&mut db, &req).unwrap();
        let recovering = execute(&mut db, &next).unwrap();
        assert_eq!(recovering["id"], "1");
        assert_eq!(recovering["execution"]["turn"]["id"], "accepted");
        claim["execution"] = Value::Null;
        assert_eq!(execute(&mut db, &claim).unwrap(), false);
        claim["action"] = json!("delete");
        assert_eq!(execute(&mut db, &claim).unwrap(), true);
        execute(&mut db, &import).unwrap();
        req["action"] = json!("list");
        assert_eq!(execute(&mut db, &req).unwrap(), json!([desktop]));
        req["projectId"] = json!("wrong");
        assert!(execute(&mut db, &req).is_err());
    }
}
