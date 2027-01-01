use super::{CatalogError, LocalCatalog, db_error, project_path, string};
use crate::sidebar::ProjectPage;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path, sync::OnceLock};

fn sql() -> Result<&'static Value, CatalogError> {
    static SQL: OnceLock<Value> = OnceLock::new();
    if let Some(value) = SQL.get() {
        return Ok(value);
    }
    let value = serde_json::from_str(include_str!(
        "../../../../packages/protocol/src/saved-prompts-sql.json"
    ))
    .map_err(|_| CatalogError::InvalidMessage)?;
    Ok(SQL.get_or_init(|| value))
}
pub(super) fn initialize(db: &Connection) -> Result<(), CatalogError> {
    db.execute_batch(string(sql()?, "schema")?)
        .map_err(db_error)
}
fn validated_fields(prompt: &Value) -> Result<(&str, &str, &str), CatalogError> {
    let id = string(prompt, "id")?;
    let name = string(prompt, "name")?.trim();
    let content = string(prompt, "content")?;
    if id.is_empty()
        || id.encode_utf16().count() > 200
        || name.is_empty()
        || name.encode_utf16().count() > 80
        || content.trim().is_empty()
        || content.encode_utf16().count() > 20000
        || prompt
            .get("projectId")
            .is_some_and(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err(CatalogError::InvalidMessage);
    }
    Ok((id, name, content))
}
fn encode(prompt: &Value) -> Result<String, CatalogError> {
    let (id, name, content) = validated_fields(prompt)?;
    let mut value = json!({"id":id,"name":name,"content":content,"nameKey":name.to_lowercase()});
    if let Some(project) = prompt.get("projectId") {
        value["projectId"] = project.clone();
    }
    Ok(value.to_string())
}
impl LocalCatalog {
    pub async fn sync_saved_prompts(
        &self,
        input: Value,
        scope: Option<ProjectPage>,
    ) -> Result<Value, CatalogError> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || store.with_database(|db| execute(db, &input, scope)))
            .await
            .map_err(|_| CatalogError::StateUnavailable)?
    }
}

// 路径授权使用异步文件系统检查。在事务内再核对实际路径，避免两次检查之间的项目重连扩大范围。
fn visible_projects(db: &Connection, scope: ProjectPage) -> Result<HashSet<String>, CatalogError> {
    let mut path = db
        .prepare_cached("SELECT path FROM visible_projects WHERE id=?")
        .map_err(db_error)?;
    let mut visible = HashSet::new();
    for project in scope.data {
        let current: Option<String> = path
            .query_row([&project.id], |row| row.get(0))
            .optional()
            .map_err(db_error)?;
        if let (Some(current), [root]) = (current, project.roots.as_slice())
            && project_path(Path::new(&current)) == root.path
        {
            visible.insert(project.id);
        }
    }
    Ok(visible)
}

// 在写事务内先检查项目权限，再比较打开编辑框时的原值。省略 expected 的旧客户端保留原接口。
fn check_expected(db: &Connection, input: &Value, id: &str) -> Result<(), CatalogError> {
    let Some(expected) = input.get("expected") else {
        return Ok(());
    };
    let removing = input["action"] == "remove";
    if expected.is_null() {
        if removing {
            return Err(CatalogError::InvalidMessage);
        }
    } else if validated_fields(expected)?.0 != id {
        return Err(CatalogError::InvalidMessage);
    }

    let matches = db
        .query_row(
            "SELECT name,content,project_id FROM saved_prompts WHERE id=?",
            [id],
            |row| {
                let name: String = row.get(0)?;
                let content: String = row.get(1)?;
                let project: Option<String> = row.get(2)?;
                let same = |value: &Value| {
                    value["name"].as_str().is_some_and(|s| s.trim() == name)
                        && value["content"] == content
                        && value["projectId"].as_str() == project.as_deref()
                };
                // 回包丢失后的同值重试已经达成目标，不要求旧值仍在。
                Ok(same(expected) || (!removing && same(&input["prompt"])))
            },
        )
        .optional()
        .map_err(db_error)?;
    let accepted = match matches {
        Some(same) => same,
        None if removing => true,
        // 新建显式传 null。已有导入回执但记录不存在，说明创建后又被删除，重放不能复活它。
        None if expected.is_null() => !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM saved_prompt_imports WHERE id=?)",
                [id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(db_error)?,
        None => false,
    };
    if !accepted {
        return Err(CatalogError::SavedPromptChanged);
    }
    Ok(())
}

fn execute(
    db: &mut Connection,
    input: &Value,
    scope: Option<ProjectPage>,
) -> Result<Value, CatalogError> {
    let sql = sql()?;
    let transaction = db
        .transaction_with_behavior(if input["action"] == "list" {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        })
        .map_err(db_error)?;
    let visible = scope
        .map(|scope| visible_projects(&transaction, scope))
        .transpose()?;
    let allowed = |project: Option<&str>| {
        project.is_none_or(|id| {
            visible
                .as_ref()
                .is_none_or(|projects| projects.contains(id))
        })
    };
    // 更新、移入、移出与删除都要核对旧记录。导入也可能命中旧版未标记的同名 ID。
    let authorize = |prompt: &Value| -> Result<(), CatalogError> {
        if visible.is_none() {
            return Ok(());
        }
        let previous: Option<String> = transaction
            .prepare_cached("SELECT project_id FROM saved_prompts WHERE id=?")
            .map_err(db_error)?
            .query_row([string(prompt, "id")?], |row| {
                row.get::<_, Option<String>>(0)
            })
            .optional()
            .map_err(db_error)?
            .flatten();
        if !allowed(previous.as_deref()) || !allowed(prompt["projectId"].as_str()) {
            return Err(CatalogError::ProjectNotFound);
        }
        Ok(())
    };
    match string(input, "action")? {
        "save" => {
            authorize(&input["prompt"])?;
            let prompt = encode(&input["prompt"])?;
            check_expected(&transaction, input, string(&input["prompt"], "id")?)?;
            let duplicate = transaction
                .query_row(string(sql, "duplicate")?, [&prompt], |_| Ok(true))
                .optional()
                .map_err(db_error)?
                .unwrap_or(false);
            if duplicate {
                return Err(CatalogError::DuplicatePrompt);
            }
            transaction
                .execute(string(sql, "save")?, [&prompt])
                .map_err(db_error)?;
            transaction
                .execute(string(sql, "receipt")?, [&prompt])
                .map_err(db_error)?;
        }
        "import" => {
            let prompts = input["prompts"]
                .as_array()
                .filter(|v| v.len() <= 1000)
                .ok_or(CatalogError::InvalidMessage)?;
            for entry in prompts {
                authorize(entry)?;
                let prompt = encode(entry)?;
                if transaction
                    .execute(string(sql, "receipt")?, [&prompt])
                    .map_err(db_error)?
                    > 0
                {
                    transaction
                        .execute(string(sql, "save")?, [&prompt])
                        .map_err(db_error)?;
                }
            }
        }
        "remove" => {
            let id = string(input, "id")?;
            if id.is_empty() || id.encode_utf16().take(201).count() > 200 {
                return Err(CatalogError::InvalidMessage);
            }
            authorize(input)?;
            check_expected(&transaction, input, id)?;
            let payload = json!({"id":id}).to_string();
            transaction
                .execute(string(sql, "receipt")?, [&payload])
                .map_err(db_error)?;
            transaction
                .execute(string(sql, "remove")?, [&payload])
                .map_err(db_error)?;
        }
        "list" => {}
        _ => return Err(CatalogError::InvalidMessage),
    }
    // 在 SQL 内过滤未获授权的正文。未限定范围传 NULL，空数组只返回全局提示词。
    let projects = visible.map(|ids| json!(ids).to_string());
    let mut values = Vec::new();
    {
        let mut list = transaction
            .prepare_cached(string(sql, "list")?)
            .map_err(db_error)?;
        let mut rows = list.query([projects]).map_err(db_error)?;
        while let Some(row) = rows.next().map_err(db_error)? {
            let raw: String = row.get(0).map_err(db_error)?;
            values.push(serde_json::from_str(&raw).map_err(|_| CatalogError::InvalidMessage)?);
        }
    }
    transaction.commit().map_err(db_error)?;
    Ok(Value::Array(values))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn stale_project_access_cannot_read_or_delete_prompts_after_relink() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(directory.path()).unwrap();
        let root = directory.path();
        store
            .call(
                "project.put",
                json!({"id":"p","path":root,"name":"原项目","createdAt":"2026-07-01"}),
            )
            .await
            .unwrap();
        let previous = store.project_page().await.unwrap();
        let prompt = json!({"id":"old","name":"检查","content":"正文","projectId":"p"});
        let all = store
            .sync_saved_prompts(
                json!({"action":"save","prompt":prompt}),
                Some(previous.clone()),
            )
            .await
            .unwrap();
        assert_eq!(all, json!([prompt]));
        store
            .call(
                "project.relink",
                json!({"id":"p","old":root,"path":root.join("new")}),
            )
            .await
            .unwrap();
        let list = json!({"action":"list"});
        assert_eq!(
            store
                .sync_saved_prompts(list.clone(), Some(previous.clone()))
                .await
                .unwrap(),
            json!([])
        );
        assert!(matches!(
            store
                .sync_saved_prompts(json!({"action":"remove","id":"old"}), Some(previous))
                .await,
            Err(CatalogError::ProjectNotFound)
        ));
        assert_eq!(store.sync_saved_prompts(list, None).await.unwrap(), all);
    }

    #[tokio::test]
    async fn shares_prompts_and_does_not_resurrect_deleted_imports() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalCatalog::at(directory.path()).unwrap();
        let prompt = json!({"id":"old","name":"检查","content":"正文"});
        assert_eq!(
            store
                .sync_saved_prompts(json!({"action":"import","prompts":[prompt]}), None)
                .await
                .unwrap(),
            json!([prompt])
        );
        store
            .sync_saved_prompts(json!({"action":"remove","id":"old"}), None)
            .await
            .unwrap();
        assert_eq!(
            store
                .sync_saved_prompts(json!({"action":"import","prompts":[prompt]}), None)
                .await
                .unwrap(),
            json!([])
        );
    }
}
