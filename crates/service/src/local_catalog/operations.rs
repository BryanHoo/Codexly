use super::*;
use rusqlite::{params, types::Value as SqlValue};

fn read(db: &Connection, table: &str, id: &str) -> Result<Value, CatalogError> {
    let mapper = if table == "managed_projects" {
        project
    } else {
        task
    };
    let select = if table == "managed_projects" {
        "SELECT * FROM visible_projects"
    } else {
        previews::SELECT
    };
    db.query_row(&format!("{select} WHERE id=?"), [id], mapper)
        .optional()
        .map(|v| v.unwrap_or(Value::Null))
        .map_err(db_error)
}
fn projects(db: &Connection) -> Result<Value, CatalogError> {
    let mut statement = db
        .prepare_cached("SELECT * FROM visible_projects ORDER BY position,id")
        .map_err(db_error)?;
    let values = statement
        .query_map([], project)
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    Ok(json!(values))
}
fn project_schema() -> Result<&'static Value, CatalogError> {
    static SCHEMA: OnceLock<Result<Value, serde_json::Error>> = OnceLock::new();
    SCHEMA
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../../packages/protocol/src/local-catalog-schema.json"
            ))
        })
        .as_ref()
        .map_err(|_| CatalogError::InvalidMessage)
}
fn put_project(db: &Connection, p: &Value) -> Result<Value, CatalogError> {
    let id = string(p, "id")?;
    let schema = project_schema()?;
    db.execute(
        string(schema, "putProjectSql")?,
        params![
            id,
            string(p, "name")?,
            string(p, "path")?,
            string(p, "createdAt")?
        ],
    )
    .map_err(db_error)?;
    read(db, "managed_projects", id)
}
// 目录和权限检查涉及文件系统，不能长期占用写锁。事务内核对授权时的原始记录，
// 避免另一端重关联、改名或隐藏后旧操作仍作用于新的项目状态。
fn check_project(db: &Connection, input: &Value) -> Result<(), CatalogError> {
    let row = read(db, "managed_projects", string(input, "id")?)?;
    if row.is_null() {
        return Err(CatalogError::ProjectNotFound);
    }
    if let Some(current) = input.get("current") {
        if current["path"] != row["path"] {
            return Err(CatalogError::ProjectRootChanged);
        }
        if current["name"] != row["name"] {
            return Err(CatalogError::ProjectNameChanged);
        }
    }
    Ok(())
}
fn relink(db: &Connection, p: &Value) -> Result<Value, CatalogError> {
    check_project(db, p)?;
    let id = string(p, "id")?;
    let old = string(p, "old")?;
    let new = string(p, "path")?;
    if db
        .execute(
            "UPDATE managed_projects SET path=? WHERE id=? AND path=?",
            params![new, id, old],
        )
        .map_err(db_error)?
        != 1
    {
        return Err(CatalogError::ProjectRootChanged);
    }
    // 按路径组件迁移，避免误改同名前缀的兄弟目录及项目外的 Git 工作树。
    let old = project_path(Path::new(old));
    let mut tasks = db
        .prepare("SELECT id,cwd,status FROM managed_tasks WHERE project_id=?")
        .map_err(db_error)?;
    let mut rows = tasks.query([id]).map_err(db_error)?;
    let mut update = db
        .prepare("UPDATE managed_tasks SET cwd=? WHERE id=?")
        .map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        if row.get::<_, String>(2).map_err(db_error)? == "active" {
            return Err(CatalogError::TaskRunning);
        }
        let cwd = project_path(Path::new(&row.get::<_, String>(1).map_err(db_error)?));
        if let Ok(relative) = Path::new(&cwd).strip_prefix(&old) {
            let mut path = Path::new(new).to_owned();
            if !relative.as_os_str().is_empty() {
                path.push(relative);
            }
            update
                .execute(params![
                    path.to_string_lossy(),
                    row.get::<_, String>(0).map_err(db_error)?
                ])
                .map_err(db_error)?;
        }
    }
    // 同步通知另一端刷新任务缓存，不改变任务时间和排序。
    db.execute(
        "INSERT INTO native_changes(kind,project) VALUES('tasks',?)",
        [id],
    )
    .map_err(db_error)?;
    read(db, "managed_projects", id)
}
fn task_digest(id: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(id.as_bytes()).into()
}

fn put_task(db: &Connection, t: &Value) -> Result<Value, CatalogError> {
    if !crate::valid_agent_engine(string(t, "provider")?) {
        return Err(CatalogError::InvalidMessage);
    }
    let id = string(t, "id")?;
    assert_immutable_binding(&read(db, "managed_tasks", id)?, t)?;
    // 创建预检和落库之间任务可能被另一端删除，插入语句内必须再次排除已删除的身份。
    db.execute(
        "INSERT INTO managed_tasks SELECT ?,?,?,?,?,?,?,?,?,?
         WHERE NOT EXISTS(SELECT 1 FROM native_task_removals WHERE digest=?)
         ON CONFLICT(id) DO NOTHING",
        params![
            id,
            t["projectId"].as_str(),
            string(t, "title")?,
            string(t, "cwd")?,
            string(t, "provider")?,
            t["sessionId"].as_str(),
            t["updatedAt"]
                .as_f64()
                .ok_or(CatalogError::InvalidMessage)?,
            t["pinned"] == true,
            t["archived"] == true,
            string(t, "status")?,
            task_digest(id)
        ],
    )
    .map_err(db_error)?;
    read(db, "managed_tasks", id)
}

fn assert_immutable_binding(current: &Value, candidate: &Value) -> Result<(), CatalogError> {
    if current.is_null() {
        return Ok(());
    }
    // 与 Web Worker 保持一致：首次绑定允许写入，同值重放允许，改绑必须显式失败。
    for key in ["provider", "projectId", "sessionId"] {
        if key == "sessionId" && current[key].is_null() {
            continue;
        }
        if let Some(value) = candidate.get(key)
            && value != &current[key]
        {
            return Err(CatalogError::ImmutableBinding);
        }
    }
    Ok(())
}

pub(super) fn execute(db: &mut Connection, op: &str, p: &Value) -> Result<Value, CatalogError> {
    match op {
        "settings.read" | "settings.write" => super::settings::execute(db, op, p),
        "attachment.read" => super::web_attachments::read(db, p),
        "attachment.consume" => {
            db.execute("UPDATE native_web_attachments SET expires_at=0 WHERE project_id=? AND id IN (SELECT json_extract(value,'$.id') FROM json_each(?))",params![string(p,"projectId")?,p["attachments"].to_string()]).map_err(db_error)?;
            Ok(Value::Null)
        }
        "todo.imported" => db
            .query_row(
                "SELECT json_group_object(draft_id,1) FROM native_draft_imports WHERE project_id=?",
                [string(p, "projectId")?],
                |r| r.get::<_, String>(0),
            )
            .map_err(db_error)
            .and_then(|s| serde_json::from_str(&s).map_err(|_| CatalogError::StateUnavailable)),
        "todo.list" | "todo.create" | "todo.import" | "todo.update" | "todo.delete" => {
            super::todos::execute(db, op, p)
        }
        "question.sync" | "question.read" | "question.update" => {
            super::questions::execute(db, op, p)
        }
        "acp.queue" => super::queue::execute(db, p),
        "acp.storage.read" | "acp.storage.claim" | "acp.storage.release" => {
            super::acp_storage_locks::execute(db, op, p)
        }
        "acp.session.bindings" => {
            let engine = string(p, "engine")?;
            let ids = p["sessionIds"]
                .as_array()
                .ok_or(CatalogError::InvalidMessage)?;
            if !crate::valid_agent_engine(engine) || ids.iter().any(|v| !v.is_string()) {
                return Err(CatalogError::InvalidMessage);
            }
            // 两个索引都按引擎和原生 ID 查找。只返回本批命中的绑定，后台身份优先于自动导入标记。
            let mut query = db
                .prepare_cached(
                    "SELECT session_id, id GLOB 'acp-import-*' FROM visible_project_tasks
                     WHERE provider = ?1 AND session_id IN (SELECT value FROM json_each(?2))
                     UNION ALL SELECT session_id, 0 FROM acp_background_sessions
                     WHERE engine = ?1 AND session_id IN (SELECT value FROM json_each(?2))",
                )
                .map_err(db_error)?;
            let entries = query
                .query_map(params![engine, p["sessionIds"].to_string()], |row| {
                    Ok((row.get::<_, String>(0)?, Value::Bool(row.get(1)?)))
                })
                .map_err(db_error)?
                .collect::<rusqlite::Result<_>>()
                .map_err(db_error)?;
            Ok(Value::Object(entries))
        }
        "acp.session.background" | "acp.session.background.list" => {
            let engine = string(p, "engine")?;
            if !crate::valid_agent_engine(engine) {
                return Err(CatalogError::InvalidMessage);
            }
            let schema = project_schema()?;
            if op == "acp.session.background.list" {
                let mut list = db
                    .prepare_cached(string(schema, "acpListBackgroundSql")?)
                    .map_err(db_error)?;
                let ids = list
                    .query_map([engine], |row| row.get::<_, String>(0))
                    .map_err(db_error)?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(db_error)?;
                return Ok(json!(ids));
            }
            let session_id = string(p, "sessionId")?;
            if session_id.is_empty() {
                return Err(CatalogError::InvalidMessage);
            }
            db.execute(
                string(schema, "acpMarkBackgroundSql")?,
                params![engine, session_id],
            )
            .map_err(db_error)?;
            Ok(Value::Null)
        }
        "acp.session.rebind" => {
            let id = string(p, "id")?;
            let session_id = string(p, "sessionId")?;
            let expected = string(p, "expectedSessionId")?;
            if [id, session_id, expected]
                .iter()
                .any(|value| value.is_empty())
            {
                return Err(CatalogError::InvalidMessage);
            }
            if session_id == expected {
                return Ok(json!(false));
            }
            // 使用与 Web 相同的条件更新，普通 task.patch 仍禁止改绑。
            db.execute(
                string(project_schema()?, "acpRebindSessionSql")?,
                params![session_id, id, expected],
            )
            .map(|changed| json!(changed == 1))
            .map_err(db_error)
        }
        "acp.title.claim" | "acp.title.finish" => super::acp_task_titles::execute(db, op, p),
        "app.preferences.read" | "app.preferences.patch" | "app.preferences.importInstructions" => {
            super::application_preferences::execute(db, op, p)
        }
        "acp.plan.view" | "acp.plan.commit" => super::acp_plan_commit::execute(db, op, p),
        "acp.plan.completion.read" | "acp.plan.completion.put" => {
            super::acp_plan_completion::execute(db, op, p)
        }
        "acp.resource.begin" | "acp.resource.seal" | "acp.resource.abort" | "acp.resource.list"
        | "acp.plan.save" => super::acp_plan_resources::execute(db, op, p),
        "acp.plan.list" | "acp.plan.due" | "acp.plan.active" | "acp.plan.nextDue" => {
            super::acp_plan_index::execute(db, op, p)
        }
        "acp.plan.arm" | "acp.plan.readState" | "acp.plan.readRun" | "acp.plan.claim"
        | "acp.plan.claimRef" | "acp.plan.finish" | "acp.plan.history" | "acp.plan.summary" => {
            super::acp_plan_state::execute(db, op, p)
        }
        "acp.plan.scope" | "acp.plan.read" | "acp.plan.set" | "acp.plan.delete" => {
            super::acp_scheduled_plans::execute(db, op, p)
        }
        "acp.submission.task"
        | "acp.submission.previous"
        | "acp.submission.read"
        | "acp.submission.begin"
        | "acp.submission.complete"
        | "acp.submission.recover"
        | "acp.submission.retry" => super::acp_submissions::execute(db, op, p),
        "project.list" => projects(db),
        "project.read" => read(db, "managed_projects", string(p, "id")?),
        "project.register" | "project.relink" => {
            // 两端可能同时添加同一目录，必须拿到写锁后再查重，保留已有项目的名称和顺序。
            let transaction = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let schema = project_schema()?;
            let existing = transaction
                .query_row(
                    string(schema, "findProjectByPathSql")?,
                    [string(p, "path")?],
                    project,
                )
                .optional()
                .map_err(db_error)?;
            let result = if op == "project.relink" {
                // 重选当前目录也不触发关联，避免无意义地释放正在使用的智能体宿主。
                if existing.is_some() {
                    return Err(CatalogError::ProjectPathInUse);
                }
                relink(&transaction, p)?
            } else if let Some(project) = existing {
                // 仅显式添加同一路径时恢复，沿用原 ID、排序和全部关联数据。
                transaction
                    .execute(
                        string(schema, "restoreProjectSql")?,
                        [string(&project, "id")?],
                    )
                    .map_err(db_error)?;
                project
            } else {
                put_project(&transaction, p)?
            };
            transaction.commit().map_err(db_error)?;
            Ok(result)
        }
        "project.put" => put_project(db, p),
        "project.rename" => {
            let name = string(p, "name")?;
            if name.trim().is_empty() || name.encode_utf16().take(201).count() > 200 {
                return Err(CatalogError::InvalidMessage);
            }
            let transaction = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(db_error)?;
            check_project(&transaction, p)?;
            transaction
                .execute(
                    "UPDATE managed_projects SET name=? WHERE id=?",
                    params![name.trim(), string(p, "id")?],
                )
                .map_err(db_error)?;
            let row = read(&transaction, "managed_projects", string(p, "id")?)?;
            transaction.commit().map_err(db_error)?;
            Ok(row)
        }
        "project.remove" => {
            let id = string(p, "id")?;
            // 任务状态检查与删除共用写事务，阻止另一进程在两者之间启动任务。
            let transaction = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(db_error)?;
            check_project(&transaction, p)?;
            let active = transaction
                .query_row(
                    "SELECT 1 FROM visible_chat_tasks WHERE project_id=? AND status='active' LIMIT 1",
                    [id],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .map_err(db_error)?;
            if active.is_some() {
                return Err(CatalogError::TaskRunning);
            }
            let sql = if p["permanent"] == true {
                "deleteProjectSql"
            } else {
                "hideProjectSql"
            };
            let removed = transaction
                .execute(string(project_schema()?, sql)?, [id])
                .map_err(db_error)?;
            transaction.commit().map_err(db_error)?;
            Ok(json!(removed > 0))
        }
        "project.reorder" => {
            let ids = p["ids"].as_array().ok_or(CatalogError::InvalidMessage)?;
            let current = projects(db)?;
            let current = current.as_array().ok_or(CatalogError::InvalidMessage)?;
            let unique = ids
                .iter()
                .filter_map(Value::as_str)
                .collect::<std::collections::HashSet<_>>();
            if ids.len() != current.len()
                || unique.len() != ids.len()
                || current
                    .iter()
                    .any(|v| !unique.contains(v["id"].as_str().unwrap_or_default()))
            {
                return Err(CatalogError::InvalidMessage);
            }
            let transaction = db.transaction().map_err(db_error)?;
            for (position, id) in ids.iter().enumerate() {
                transaction
                    .execute(
                        "UPDATE managed_projects SET position=? WHERE id=?",
                        params![position as i64, id.as_str()],
                    )
                    .map_err(db_error)?;
            }
            transaction.commit().map_err(db_error)?;
            projects(db)
        }
        "task.put" => put_task(db, p),
        "task.read" => {
            let id = string(p, "id")?;
            let row = read(db, "managed_tasks", id)?;
            // 只在准备创建时区别已删除和从未创建。常规目录读取仍将删除的任务视为不存在。
            if p["forCreation"] == true
                && row.is_null()
                && db
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM native_task_removals WHERE digest=?)",
                        [task_digest(id)],
                        |row| row.get::<_, bool>(0),
                    )
                    .map_err(db_error)?
            {
                return Ok(json!({"creationConflict":true}));
            }
            Ok(row)
        }
        "task.preview" => {
            let id = string(p, "id")?;
            if read(db, "managed_tasks", id)?.is_null() {
                return Err(CatalogError::InvalidMessage);
            }
            previews::write(db, id, string(p, "preview")?)?;
            read(db, "managed_tasks", id)
        }
        "task.recoverPreviews" => Ok(json!(previews::recover(
            db,
            Path::new(string(p, "databasePath")?)
        )?)),
        "task.workspaceUsed" => db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM managed_tasks WHERE cwd=?)",
                [string(p, "cwd")?],
                |row| row.get::<_, bool>(0),
            )
            .map(Value::Bool)
            .map_err(db_error),
        "task.bindings" => {
            let mut statement = db.prepare_cached(previews::SELECT).map_err(db_error)?;
            Ok(json!(
                statement
                    .query_map([], task)
                    .map_err(db_error)?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(db_error)?
            ))
        }
        "task.patch" => {
            // 先持写锁再读取整行，避免状态补丁覆盖另一连接刚提交的名称或管理字段。
            let transaction = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let result = patch_task(&transaction, p)?;
            transaction.commit().map_err(db_error)?;
            Ok(result)
        }
        "task.remove" => {
            let transaction = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(db_error)?;
            let id = string(p, "id")?;
            let task = read(&transaction, "managed_tasks", id)?;
            if task["status"] == "active" {
                return Err(CatalogError::TaskRunning);
            }
            // 列表读取和真正删除之间可能已在另一端恢复任务。必须在同一个写事务内
            // 复核归档日期和状态，且在隐藏原生会话、删除历史等任何副作用之前退出。
            if let Some(filter) = p.get("archivedFilter") {
                let filter = crate::acp_task_management::ArchiveFilter::parse(filter)?;
                if task["archived"] != true
                    || !filter.matches(&super::sidebar::map_task(&task)?.updated_at)
                {
                    return Ok(json!(false));
                }
            }
            if p["hideNativeSession"] == true
                && let Some(session_id) = task["sessionId"].as_str()
            {
                transaction.execute(
                    "INSERT OR IGNORE INTO acp_background_sessions(engine, session_id) VALUES (?, ?)",
                    params![string(&task, "provider")?, session_id],
                ).map_err(db_error)?;
            }
            let removed = transaction
                .execute("DELETE FROM managed_tasks WHERE id=?", [id])
                .map_err(db_error)?
                > 0;
            if removed {
                // 空任务和分支可能没有任何投递回执。只保留 ID 摘要，不留目录、会话或正文。
                transaction
                    .execute(
                        "INSERT INTO native_task_removals VALUES(?)",
                        [task_digest(id)],
                    )
                    .map_err(db_error)?;
            }
            transaction.commit().map_err(db_error)?;
            Ok(json!(removed))
        }
        "task.list" => list_tasks(db, p),
        "migration.done" => Ok(json!(
            db.query_row(
                "SELECT 1 FROM managed_catalog_migration WHERE id=1",
                [],
                |r| r.get::<_, i64>(0)
            )
            .optional()
            .map_err(db_error)?
            .is_some()
        )),
        "migration.import" => {
            let transaction = db.transaction().map_err(db_error)?;
            if transaction
                .query_row(
                    "SELECT 1 FROM managed_catalog_migration WHERE id=1",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .map_err(db_error)?
                .is_some()
            {
                return Ok(Value::Null);
            }
            for project in p["projects"]
                .as_array()
                .ok_or(CatalogError::InvalidMessage)?
            {
                put_project(&transaction, project)?;
            }
            for task in p["tasks"].as_array().ok_or(CatalogError::InvalidMessage)? {
                put_task(&transaction, task)?;
            }
            transaction
                .execute("INSERT INTO managed_catalog_migration VALUES (1)", [])
                .map_err(db_error)?;
            transaction.commit().map_err(db_error)?;
            Ok(Value::Null)
        }
        _ => Err(CatalogError::InvalidMessage),
    }
}
fn list_tasks(db: &Connection, p: &Value) -> Result<Value, CatalogError> {
    let mut clauses = vec!["archived = ?"];
    let mut values = vec![SqlValue::Integer(i64::from(p["archived"] == true))];
    if let Some(providers) = p.get("providers") {
        let providers = providers.as_array().ok_or(CatalogError::InvalidMessage)?;
        if providers.len() > 256
            || providers
                .iter()
                .any(|provider| !provider.as_str().is_some_and(crate::valid_agent_engine))
        {
            return Err(CatalogError::InvalidMessage);
        }
        // 引擎过滤先于 LIMIT 和游标，避免未启用引擎挤占综合搜索的候选页。
        clauses.push("provider IN (SELECT value FROM json_each(?))");
        values.push(SqlValue::Text(Value::Array(providers.clone()).to_string()));
    }
    if let Some(project) = p.get("projectId") {
        clauses.push("project_id IS ?");
        values.push(
            project
                .as_str()
                .map_or(SqlValue::Null, |s| SqlValue::Text(s.to_owned())),
        );
    }
    if p["completed"] == true {
        clauses.push("status IN ('idle','notLoaded')");
    }
    if p["pinned"] == true {
        clauses.push("pinned = 1");
    }
    if let Some(search) = p["searchTerm"].as_str() {
        clauses.push("instr(lower(COALESCE(NULLIF(title,''),preview,'')),lower(?)) > 0");
        values.push(SqlValue::Text(search.to_owned()));
    }
    if let Some(cursor) = p["cursor"].as_str() {
        let cursor: (f64, String) =
            serde_json::from_str(cursor).map_err(|_| CatalogError::InvalidMessage)?;
        clauses.push("(updated_at,id) < (?,?)");
        values.extend([SqlValue::Real(cursor.0), SqlValue::Text(cursor.1)]);
    }
    let limit = p["limit"].as_u64().unwrap_or(50).clamp(1, 100) as usize;
    values.push(SqlValue::Integer((limit + 1) as i64));
    let mut statement = db
        .prepare_cached(&format!(
            "{} WHERE {} ORDER BY updated_at DESC,id DESC LIMIT ?",
            previews::SELECT,
            clauses.join(" AND ")
        ))
        .map_err(db_error)?;
    let mut data = statement
        .query_map(rusqlite::params_from_iter(values), task)
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    let more = data.len() > limit;
    data.truncate(limit);
    let cursor = if more {
        data.last()
            .map(|t| json!([t["updatedAt"], t["id"]]).to_string())
    } else {
        None
    };
    Ok(json!({"data":data,"nextCursor":cursor}))
}

fn patch_task(db: &Connection, p: &Value) -> Result<Value, CatalogError> {
    let mut next = read(db, "managed_tasks", string(p, "id")?)?;
    if next.is_null() {
        return Err(CatalogError::InvalidMessage);
    }
    assert_immutable_binding(&next, p)?;
    if next["status"] == "active" && p["archived"] == true {
        return Err(CatalogError::TaskRunning);
    }
    for key in [
        "title",
        "cwd",
        "sessionId",
        "updatedAt",
        "pinned",
        "archived",
        "status",
    ] {
        if let Some(value) = p.get(key)
            && (key != "sessionId" || next[key].is_null())
        {
            next[key] = value.clone();
        }
    }
    if p.get("title").is_some() {
        let title = string(&next, "title")?.trim().to_owned();
        if title.is_empty() {
            return Err(CatalogError::InvalidMessage);
        }
        next["title"] = json!(title);
    }
    db.execute("UPDATE managed_tasks SET title=?,cwd=?,session_id=?,updated_at=?,pinned=?,archived=?,status=? WHERE id=?",
        params![string(&next,"title")?,string(&next,"cwd")?,next["sessionId"].as_str(),next["updatedAt"].as_f64(),next["pinned"]==true,next["archived"]==true,string(&next,"status")?,string(&next,"id")?]).map_err(db_error)?;
    Ok(next)
}
