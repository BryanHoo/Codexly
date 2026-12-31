//! 桌面旧版项目草稿只在后台导入。旧索引和正文都保留，删除待办不能清掉迁移标记。
use super::*;
use crate::{encoding::encode_lower_hex, workspace};
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

fn parse(preferences: &BTreeMap<String, String>, key: &str) -> Option<Value> {
    serde_json::from_str(preferences.get(key)?).ok()
}

async fn prepare(
    root: &Path,
    project: &str,
    mut record: Value,
) -> Option<(Value, Vec<(String, Value)>)> {
    let mut draft = record
        .get_mut("workingDraft")
        .map(Value::take)
        .unwrap_or_else(|| record["draft"].take());
    if !super::todos::valid_draft(&draft) {
        return None;
    }
    let mut files = Vec::new();
    for file in draft["attachments"].as_array_mut()? {
        let source = file.get("attachment").unwrap_or(file);
        let path = workspace::validate_attachment(root, project, source["id"].as_str()?)
            .await
            .ok()?;
        let size = tokio::fs::metadata(&path).await.ok()?.len();
        let kind = source["kind"].as_str()?;
        let limit = if kind == "directory" {
            32768
        } else {
            workspace::max_content_bytes(kind).ok()? as u64
        };
        if size == 0
            || size > limit
            || source["size"] != size
            || ["name", "mediaType"].iter().any(|k| {
                source[k]
                    .as_str()
                    .is_none_or(|s| !(1..=255).contains(&s.encode_utf16().count()))
            })
        {
            return None;
        }
        // 只引用经校验的项目文件，永不把偏好里的绝对路径、预览地址或其他字段交给客户端。
        let key = encode_lower_hex(Sha256::digest(uuid::Uuid::new_v4().as_bytes()));
        let mut metadata = json!({"id":path,"name":source["name"],"mediaType":source["mediaType"],"kind":kind,"size":size});
        files.push((key.clone(), metadata.clone()));
        metadata["id"] = json!(key);
        *file = metadata;
    }
    let todo = json!({"draft":draft,"createdAt":record["createdAt"].as_u64().filter(|n| *n <= 9_007_199_254_740_991)?,"updatedAt":record["updatedAt"].as_u64().filter(|n| *n <= 9_007_199_254_740_991)?,
        "version":1,"projectId":project,"id":record["id"].as_str()?});
    Some((todo, files))
}

fn save(
    db: &mut Connection,
    mut todo: Value,
    files: Vec<(String, Value)>,
) -> Result<(), CatalogError> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let project = string(&todo, "projectId")?.to_owned();
    let id = string(&todo, "id")?.to_owned();
    if tx
        .execute(
            "INSERT OR IGNORE INTO native_draft_imports(project_id,draft_id)
                        SELECT id, ? FROM managed_projects WHERE id=?",
            params![id, project],
        )
        .map_err(db_error)?
        == 0
    {
        return Ok(());
    }
    // 历史来源重名时两个版本都保留。授权、时间戳和迁移标记必须全部提交或全部回滚。
    if tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM project_todos WHERE project_id=? AND id=?)",
            params![project, id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(db_error)?
    {
        todo["id"] = json!(uuid::Uuid::new_v4().to_string());
    }
    tx.execute(
        "INSERT INTO project_todos(project_id,id,version,updated_at,record_json) VALUES(?,?,1,?,?)",
        params![
            project,
            string(&todo, "id")?,
            todo["updatedAt"]
                .as_i64()
                .ok_or(CatalogError::InvalidMessage)?,
            todo.to_string()
        ],
    )
    .map_err(db_error)?;
    for (key, file) in files {
        // 旧文件不移交删除权，只有待办仍引用时才允许下载。
        tx.execute(
            "INSERT INTO native_web_attachments(project_id,id,metadata,expires_at) VALUES(?,?,?,0)",
            params![project, key, file.to_string()],
        )
        .map_err(db_error)?;
    }
    tx.commit().map_err(db_error)
}

impl LocalCatalog {
    pub async fn import_project_drafts(
        &self,
        preferences: BTreeMap<String, String>,
    ) -> Result<(), CatalogError> {
        let root = self.path.parent().ok_or(CatalogError::StateUnavailable)?;
        for key in preferences.keys() {
            let Some(project) = key.strip_prefix("codeagent:project-drafts:v1:") else {
                continue;
            };
            let Some(index) = parse(&preferences, key) else {
                continue;
            };
            let Some(entries) = index["drafts"].as_array() else {
                continue;
            };
            let imported = self
                .call("todo.imported", json!({"projectId":project}))
                .await?;
            for item in entries {
                let Some(id) = item["id"].as_str().filter(|id| !id.is_empty()) else {
                    continue;
                };
                if imported.get(id).is_some() {
                    continue;
                }
                let key = format!("codeagent:project-draft:v1:{project}:{id}");
                let Some(record) = parse(&preferences, &key).filter(|r| r["id"] == id) else {
                    continue;
                };
                let Some((todo, files)) = prepare(root, project, record).await else {
                    log::warn!("旧项目草稿或附件校验未通过，已保留原记录");
                    continue;
                };
                let store = self.clone();
                tokio::task::spawn_blocking(move || {
                    store.with_database(|db| save(db, todo, files))
                })
                .await
                .map_err(|_| CatalogError::StateUnavailable)??;
            }
        }
        Ok(())
    }
}
