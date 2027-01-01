use super::*;
use rusqlite::{TransactionBehavior, params};

/// 所有客户端共用 v28 的项目待办表。
fn list(db: &Connection, project: &str) -> Result<Vec<Value>, CatalogError> {
    db.prepare_cached(
        "SELECT record_json FROM project_todos WHERE project_id=? ORDER BY updated_at DESC,id",
    )
    .map_err(db_error)?
    .query_map([project], |row| row.get::<_, String>(0))
    .map_err(db_error)?
    .map(|row| {
        serde_json::from_str(&row.map_err(db_error)?).map_err(|_| CatalogError::StateUnavailable)
    })
    .collect()
}

fn valid_part(part: &Value) -> bool {
    if part.as_object().is_none_or(|p| p.len() != 2) {
        return false;
    }
    let nonempty = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty());
    match part["type"].as_str() {
        Some("text") => part["text"]
            .as_str()
            .is_some_and(|t| t.encode_utf16().count() <= 200000),
        Some("skill") => {
            let skill = &part["skill"];
            skill.as_object().is_some_and(|s| s.len() == 5)
                && skill["description"].is_string()
                && ["displayName", "id", "name"]
                    .iter()
                    .all(|k| nonempty(&skill[*k]))
                && matches!(
                    skill["scope"].as_str(),
                    Some("user" | "repo" | "system" | "admin")
                )
        }
        Some("file") => {
            let file = &part["file"];
            file.as_object().is_some_and(|f| f.len() == 4)
                && nonempty(&file["name"])
                && file["rootId"]
                    .as_str()
                    .is_some_and(|s| (1..=64).contains(&s.encode_utf16().count()))
                && file["rootPath"].as_str().is_some_and(|s| {
                    Path::new(s).is_absolute()
                        && s.encode_utf16().count() <= 32768
                        && !s.contains(['\0', '\n', '\r'])
                })
                && file["path"].as_str().is_some_and(|s| {
                    !s.contains(['\\', '\0', '\n', '\r'])
                        && s.as_bytes().get(1) != Some(&b':')
                        && s.split('/').all(|part| !matches!(part, "" | "." | ".."))
                })
        }
        _ => false,
    }
}

pub(super) fn valid_draft(draft: &Value) -> bool {
    !(draft.as_object().is_none_or(|d| d.len() != 2)
        || draft["content"]
            .as_array()
            .is_none_or(|parts| parts.len() > 2000 || !parts.iter().all(valid_part))
        || draft["attachments"]
            .as_array()
            .is_none_or(|a| a.len() > crate::workspace::MAX_ATTACHMENT_REFS))
}

pub(super) fn execute(db: &mut Connection, op: &str, input: &Value) -> Result<Value, CatalogError> {
    let project = string(input, "projectId")?;
    if op == "todo.list" {
        return Ok(json!({"data":list(db,project)?}));
    }
    let id = string(input, "id")?;
    let draft = &input["draft"];
    if op != "todo.delete" && !valid_draft(draft) {
        return Err(CatalogError::InvalidMessage);
    }
    // 在写事务中复查项目和版本，避免项目删除或另一窗口更新后用过期内容覆盖。
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    if !tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM managed_projects WHERE id=?)",
            [project],
            |r| r.get::<_, bool>(0),
        )
        .map_err(db_error)?
    {
        return Ok(json!({"error":"PROJECT_NOT_FOUND"}));
    }
    let raw = tx
        .query_row(
            "SELECT record_json FROM project_todos WHERE project_id=? AND id=?",
            [project, id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(db_error)?;
    let current: Value = raw
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|_| CatalogError::StateUnavailable)?
        .unwrap_or(Value::Null);
    // 创建键决定 ID。回执随项目清理，不随待办删除，否则旧客户端断线重试会恢复已删除的内容。
    let replay = if op == "todo.create" {
        let digest = string(input, "fingerprint")?;
        let inserted = tx
            .execute(
                "INSERT INTO native_todo_creations(project_id,todo_id,fingerprint)
                 VALUES(?,?,?) ON CONFLICT DO NOTHING",
                params![project, id, digest],
            )
            .map_err(db_error)?;
        if inserted == 0 {
            let recorded = tx
                .query_row(
                    "SELECT fingerprint FROM native_todo_creations WHERE project_id=? AND todo_id=?",
                    [project,id], |row|row.get::<_,String>(0),
                )
                .map_err(db_error)?;
            if current.is_null() || recorded != digest {
                return Ok(json!({"error":"IDEMPOTENCY_CONFLICT"}));
            }
        }
        inserted == 0
    } else {
        false
    };
    let mut result = if replay || op == "todo.import" && !current.is_null() {
        json!({"todo":current})
    } else if current.is_null() && op == "todo.delete" {
        json!({"deleted":false})
    } else if current.is_null() && op == "todo.update" {
        return Ok(json!({"error":"PROJECT_TODO_NOT_FOUND"}));
    } else if current["version"] != input["expectedVersion"] {
        return Ok(json!({"error":"PROJECT_TODO_CHANGED"}));
    } else if op == "todo.delete" {
        tx.execute(
            "DELETE FROM project_todos WHERE project_id=? AND id=?",
            [project, id],
        )
        .map_err(db_error)?;
        json!({"deleted":true})
    } else {
        if current.is_null()
            && tx
                .query_row(
                    "SELECT count(*) FROM project_todos WHERE project_id=?",
                    [project],
                    |r| r.get::<_, i64>(0),
                )
                .map_err(db_error)?
                >= 1000
        {
            return Err(CatalogError::StateUnavailable);
        }
        // HTTP 校验与写入间可能发生回收。持写锁复查引用，避免提交指向已删除文件的草稿。
        for item in draft["attachments"]
            .as_array()
            .ok_or(CatalogError::InvalidMessage)?
        {
            let key = string(item, "id")?;
            if super::web_attachments::read(&tx,&json!({"projectId":project,"id":key}))?.is_null()
                && !tx.query_row("SELECT EXISTS(SELECT 1 FROM project_todo_attachments WHERE project_id=? AND attachment_id=?)",[project,key],|r|r.get::<_,bool>(0)).map_err(db_error)? {
                return Ok(json!({"error":"ATTACHMENT_NOT_FOUND"}));
            }
        }
        let now = jiff::Timestamp::now().as_millisecond();
        let version = current["version"]
            .as_i64()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or(CatalogError::StateUnavailable)?;
        let todo = json!({"projectId":project,"id":id,"draft":draft,"version":version,"createdAt":current["createdAt"].as_i64().unwrap_or(now),"updatedAt":now});
        tx.execute("INSERT INTO project_todos(project_id,id,version,updated_at,record_json) VALUES(?,?,?,?,?) ON CONFLICT(project_id,id) DO UPDATE SET version=excluded.version,updated_at=excluded.updated_at,record_json=excluded.record_json",params![project,id,version,now,todo.to_string()]).map_err(db_error)?;
        // 新附件已有持久文件与项目索引。保留旧版本的二进制，移除草稿不再引用的条目。
        tx.execute("DELETE FROM project_todo_attachments WHERE project_id=? AND todo_id=? AND attachment_id NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?))",params![project,id,draft["attachments"].to_string()]).map_err(db_error)?;
        json!({"todo":todo})
    };
    // 共享 SDK 只合并此次变更，旧客户端仍可取得同一事务内的全量快照。
    if input["changeOnly"] != true {
        result["todos"] = json!({"data":list(&tx,project)?});
    }
    tx.commit().map_err(db_error)?;
    Ok(result)
}

impl LocalCatalog {
    pub async fn todo_attachment(
        &self,
        project: &str,
        id: &str,
    ) -> Result<Option<(Value, Vec<u8>)>, CatalogError> {
        let store = self.clone();
        let project = project.to_owned();
        let id = id.to_owned();
        // 旧待办的附件归属以仍然存在的记录为准。检查元数据和大小后才将 BLOB 拷出 SQLite。
        tokio::task::spawn_blocking(move || { store.with_database(|db| {
            if !db.table_exists(None,"project_todo_attachments").map_err(db_error)? {return Ok(None)}
            let mut query=db.prepare_cached("SELECT metadata, length(content), content FROM project_todo_attachments WHERE project_id=? AND attachment_id=? LIMIT 1").map_err(db_error)?;
            let mut rows=query.query(params![project,id]).map_err(db_error)?;
            let Some(row)=rows.next().map_err(db_error)? else{return Ok(None)};
            let raw:String=row.get(0).map_err(db_error)?;
            let metadata:Value=serde_json::from_str(&raw).map_err(|_|CatalogError::StateUnavailable)?;
            let size:i64=row.get(1).map_err(db_error)?;
            let limit=crate::workspace::max_content_bytes(metadata["kind"].as_str().unwrap_or_default()).map_err(|_|CatalogError::InvalidMessage)?;
            if metadata["id"]!=id || metadata["size"]!=size || size>limit as i64 {return Err(CatalogError::InvalidMessage)}
            Ok(Some((metadata,row.get(2).map_err(db_error)?)))
        }) }).await.map_err(|_|CatalogError::StateUnavailable)?
    }
}
