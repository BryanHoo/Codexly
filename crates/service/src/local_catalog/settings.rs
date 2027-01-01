use super::*;
use rusqlite::{Row, TransactionBehavior, params};

fn row(r: &Row<'_>) -> rusqlite::Result<Value> {
    let policy: String = r.get("approval_policy")?;
    let mut value = json!({"approvalPolicy":if policy.starts_with('{'){serde_json::from_str::<Value>(&policy).map_err(|_|rusqlite::Error::InvalidQuery)?}else{json!(policy)},
 "approvalsReviewer":r.get::<_,String>("approvals_reviewer")?,
 "model":r.get::<_,String>("model")?,"reasoningEffort":r.get::<_,String>("reasoning_effort")?,
 "sandboxMode":r.get::<_,String>("sandbox_mode")?});
    if r.as_ref().column_index("fast_mode").is_ok() {
        value["fastMode"] = json!(r.get::<_, bool>("fast_mode")?)
    }
    if r.as_ref().column_index("default_agent").is_ok() {
        for (name, column) in [
            ("defaultAgent", "default_agent"),
            ("defaultModel", "commit_message_model"),
            ("commitMessagePrompt", "commit_message_prompt"),
            ("taskTitlePrompt", "task_title_prompt"),
            ("promptOptimizationPrompt", "prompt_optimization_prompt"),
            ("defaultOpenAppId", "default_open_app_id"),
            ("followUpBehavior", "follow_up_behavior"),
        ] {
            if let Some(v) = r.get::<_, Option<String>>(column)? {
                value[name] = json!(v)
            }
        }
        value["pet"] = json!({"enabled":r.get::<_,bool>("pet_enabled")?,"selectedPetId":r.get::<_,Option<String>>("pet_id")?});
    }
    Ok(value)
}
fn policy(v: &Value) -> String {
    v["approvalPolicy"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v["approvalPolicy"].to_string())
}
pub(super) fn execute(db: &mut Connection, op: &str, p: &Value) -> Result<Value, CatalogError> {
    let id = p["projectId"].as_str();
    let task = p["taskId"].as_str();
    if op == "settings.read" {
        let global = db
            .query_row("SELECT * FROM global_settings WHERE id=1", [], row)
            .optional()
            .map_err(db_error)?;
        let project: Option<String> = db
            .query_row(
                "SELECT settings FROM native_project_defaults WHERE project_id=?",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db_error)?;
        let project = match project {
            Some(raw) => Some(
                serde_json::from_str::<Value>(&raw).map_err(|_| CatalogError::StateUnavailable)?,
            ),
            None => db
                .query_row(
                    "SELECT * FROM project_defaults WHERE project_id=?",
                    [id],
                    row,
                )
                .optional()
                .map_err(db_error)?,
        };
        let task = db
            .query_row(
                "SELECT * FROM task_settings WHERE project_id=? AND task_id=?",
                params![id, task],
                row,
            )
            .optional()
            .map_err(db_error)?;
        return Ok(json!({"global":global,"project":project,"task":task}));
    }
    // 旧项目表依赖已废弃的 projects 外键。新增记录关联统一目录，旧记录只在首次覆盖前读取。
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    if let Some(v) = p.get("global") {
        let now = jiff::Timestamp::now().to_string();
        tx.execute("INSERT INTO global_settings(id,prompt_optimization_prompt,task_title_prompt,default_agent,approval_policy,approvals_reviewer,commit_message_model,commit_message_prompt,model,reasoning_effort,sandbox_mode,default_open_app_id,fast_mode,follow_up_behavior,pet_enabled,pet_id,updated_at)
 VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
 prompt_optimization_prompt=excluded.prompt_optimization_prompt,task_title_prompt=excluded.task_title_prompt,default_agent=excluded.default_agent,approval_policy=excluded.approval_policy,approvals_reviewer=excluded.approvals_reviewer,commit_message_model=excluded.commit_message_model,commit_message_prompt=excluded.commit_message_prompt,model=excluded.model,reasoning_effort=excluded.reasoning_effort,sandbox_mode=excluded.sandbox_mode,default_open_app_id=excluded.default_open_app_id,fast_mode=excluded.fast_mode,follow_up_behavior=excluded.follow_up_behavior,pet_enabled=excluded.pet_enabled,pet_id=excluded.pet_id,updated_at=excluded.updated_at",
 params![v["promptOptimizationPrompt"].as_str().unwrap_or(""),v["taskTitlePrompt"].as_str().unwrap_or(""),v["defaultAgent"].as_str(),policy(v),v["approvalsReviewer"].as_str(),v["defaultModel"].as_str(),v["commitMessagePrompt"].as_str(),v["model"].as_str(),v["reasoningEffort"].as_str(),v["sandboxMode"].as_str(),v["defaultOpenAppId"].as_str(),v["fastMode"].as_bool(),v["followUpBehavior"].as_str(),v["pet"]["enabled"].as_bool(),v["pet"]["selectedPetId"].as_str(),now]).map_err(db_error)?;
    }
    if let Some(v) = p.get("task") {
        write_task(&tx, p, v)?;
    }
    if let Some(v) = p.get("project") {
        tx.execute("INSERT INTO native_project_defaults(project_id,settings) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET settings=excluded.settings",params![id,v.to_string()]).map_err(db_error)?;
    }
    tx.commit().map_err(db_error)?;
    Ok(Value::Null)
}

// 在同一写事务里复核任务归属、运行状态和当前审批人，防止另一端在请求校验后
// 启动回合或删除任务。这里只保存长期选项，回合专属的快速模式等不会污染后续回合。
pub(super) fn write_task(
    tx: &rusqlite::Transaction<'_>,
    p: &Value,
    v: &Value,
) -> Result<(), CatalogError> {
    let id = string(p, "projectId")?;
    let task = string(p, "taskId")?;
    let change_while_active: bool = tx.query_row(
        "SELECT status='active' AND (SELECT approvals_reviewer FROM task_settings
          WHERE project_id=?1 AND task_id=?2) IS NOT ?3 FROM managed_tasks WHERE project_id=?1 AND id=?2",
        params![id, task, string(v,"approvalsReviewer")?], |row| row.get(0)
    ).map_err(db_error)?;
    if change_while_active {
        return Err(CatalogError::TaskRunning);
    }
    let now = jiff::Timestamp::now().to_string();
    tx.execute("INSERT INTO task_settings(project_id,task_id,approval_policy,approvals_reviewer,model,reasoning_effort,sandbox_mode,updated_at) VALUES(?,?,?,?,?,?,?,?)
 ON CONFLICT(project_id,task_id) DO UPDATE SET approval_policy=excluded.approval_policy,approvals_reviewer=excluded.approvals_reviewer,model=excluded.model,reasoning_effort=excluded.reasoning_effort,sandbox_mode=excluded.sandbox_mode,updated_at=excluded.updated_at",
 params![id,task,policy(v),v["approvalsReviewer"].as_str(),v["model"].as_str(),v["reasoningEffort"].as_str(),v["sandboxMode"].as_str(),now]).map_err(db_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejected_defaults_roll_back_task_settings_in_the_same_transaction() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE managed_tasks(id TEXT PRIMARY KEY, project_id TEXT, status TEXT);
          INSERT INTO managed_tasks VALUES('t','p','idle');
          CREATE TABLE task_settings(project_id TEXT, task_id TEXT,
          approval_policy TEXT, approvals_reviewer TEXT,model TEXT,reasoning_effort TEXT,
          sandbox_mode TEXT,updated_at TEXT,engine_options TEXT,PRIMARY KEY(project_id,task_id));
          CREATE TABLE native_project_defaults(project_id TEXT PRIMARY KEY,settings TEXT);
          CREATE TRIGGER reject_defaults BEFORE UPDATE ON native_project_defaults
          BEGIN SELECT RAISE(ABORT,'write failed'); END;",
        )
        .unwrap();
        let mut update = json!({"projectId":"p","taskId":"t",
          "task":{"model":"original","approvalPolicy":"never","approvalsReviewer":"user","reasoningEffort":"","sandboxMode":"read-only"},
          "project":{"model":"original"}});
        execute(&mut db, "settings.write", &update).unwrap();
        update["task"]["model"] = json!("new");
        update["project"]["model"] = json!("new");
        assert!(execute(&mut db, "settings.write", &update).is_err());
        assert_eq!(
            db.query_row("SELECT model FROM task_settings", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "original"
        );
        assert_eq!(
            db.query_row(
                "SELECT json_extract(settings,'$.model') FROM native_project_defaults",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "original"
        );
    }
}
