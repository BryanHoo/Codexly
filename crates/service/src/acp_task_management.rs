use crate::local_catalog::{CatalogError, LocalCatalog, sidebar::map_task};
use serde_json::{Value, json};

/// 接续只信任同项目来源任务的工作目录。临时任务由各端独立分配目录。
pub async fn continuation_workspace(
    catalog: &LocalCatalog,
    project: &str,
    source: &str,
    engine: &str,
) -> Result<Option<String>, CatalogError> {
    if source.trim().is_empty() || source.len() > 256 {
        return Err(CatalogError::InvalidMessage);
    }
    let row = catalog.owned_task(project, source).await?;
    if row["provider"] == engine || row["status"] == "active" {
        return Err(CatalogError::InvalidMessage);
    }
    if project == "temporary" {
        return Ok(None);
    }
    Ok(Some(
        row["cwd"]
            .as_str()
            .ok_or(CatalogError::InvalidMessage)?
            .to_owned(),
    ))
}

pub fn validate(method: &str, params: &Value) -> Result<(), CatalogError> {
    let keys: &[&str] = match method {
        "task.fork" => &["taskId", "lastTurnId", "lastItemId", "idempotencyKey"],
        "task.pin" => &["taskId", "pinned"],
        "task.rename" => &["taskId", "title"],
        "task.archive" | "task.unarchive" | "task.delete" => &["taskId"],
        _ => return Ok(()),
    };
    let valid_keys = params
        .as_object()
        .is_some_and(|values| values.keys().all(|key| keys.contains(&key.as_str())));
    let valid_input = match method {
        "task.fork" => {
            let valid_text = |key: &str, limit: usize| {
                params[key].as_str().is_some_and(|text| {
                    !text.trim().is_empty() && text.chars().take(limit + 1).count() <= limit
                })
            };
            valid_text("idempotencyKey", 128)
                && (params.get("lastTurnId").is_none() || valid_text("lastTurnId", 1024))
                && (params.get("lastItemId").is_none()
                    || (valid_text("lastTurnId", 1024) && valid_text("lastItemId", 2048)))
        }
        "task.pin" => params["pinned"].is_boolean(),
        // 与前端及共享 Schema 的 UTF-16 长度一致，不把表情字符算成单个单元。
        "task.rename" => params["title"].as_str().is_some_and(|title| {
            !title.trim().is_empty() && title.encode_utf16().take(201).count() <= 200
        }),
        _ => true,
    };
    if !valid_keys || !valid_input {
        return Err(CatalogError::InvalidMessage);
    }
    Ok(())
}

/// 只在共享宿主确认后调用；不重做执行、不启动模型、不把裸元数据冒充旧 DTO。
pub async fn response(
    catalog: &LocalCatalog,
    project: &str,
    task: &str,
    method: &str,
) -> Result<Option<Value>, CatalogError> {
    let status = match method {
        "task.archive" => Some("archived"),
        "task.delete" => Some("deleted"),
        _ => None,
    };
    if let Some(status) = status {
        // 删除成功后目录已不存在，状态响应使用原请求身份，不能再查目录或伪造列表。
        return Ok(Some(json!({"status":status,"taskId":task})));
    }
    if !matches!(method, "task.pin" | "task.rename" | "task.unarchive") {
        return Ok(None);
    }
    let task = map_task(&catalog.owned_task(project, task).await?)?;
    Ok(Some(json!({"task":task})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn management_response_should_wrap_authoritative_catalog_and_preserve_identity() {
        let directory = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(directory.path()).unwrap();
        catalog.call("project.put", json!({"id":"p","name":"项目","path":directory.path().to_string_lossy(),"createdAt":"2026-11-12T00:00:00Z"})).await.unwrap();
        for engine in ["codex", "claude"] {
            let id = format!("task-{engine}");
            catalog.call("task.put", json!({"id":id,"provider":engine,"projectId":"p","sessionId":"native-old",
                "cwd":"/workspace","title":"权威标题","updatedAt":1,"pinned":true,"archived":false,"status":"idle"})).await.unwrap();
            for method in ["task.pin", "task.rename", "task.unarchive"] {
                let result = response(&catalog, "p", &id, method).await.unwrap().unwrap();
                assert_eq!(result["task"]["id"], id);
                assert_eq!(result["task"]["title"], "权威标题");
                assert_eq!(result["task"]["projectId"], "p");
                assert_eq!(result["task"]["pinned"], true);
                assert_eq!(result["task"]["workspacePath"], "/workspace");
                assert!(result["task"].get("sessionId").is_none());
            }
            assert!(response(&catalog, "other", &id, "task.pin").await.is_err());
            assert_eq!(
                catalog.call("task.read", json!({"id":id})).await.unwrap()["sessionId"],
                "native-old"
            );
        }
    }

    #[tokio::test]
    async fn temporary_management_response_should_preserve_scope_and_host_path() {
        let directory = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(directory.path()).unwrap();
        let cwd = r"C:\work\临时任务";
        catalog.call("task.put", json!({"id":"temporary-task","provider":"claude","projectId":null,"sessionId":"native-history",
            "cwd":cwd,"title":"临时历史","updatedAt":1,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
        let result = response(&catalog, "temporary", "temporary-task", "task.rename")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result["task"]["projectId"], "temporary");
        assert_eq!(result["task"]["workspacePath"], cwd);
        assert_eq!(result["task"]["engine"], "claude");
        assert!(
            catalog
                .call("task.read", json!({"id":"temporary-task"}))
                .await
                .unwrap()["projectId"]
                .is_null()
        );
    }

    #[tokio::test]
    async fn deleted_response_should_not_read_removed_history_or_change_other_responses() {
        let directory = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(directory.path()).unwrap();
        for (method, status) in [("task.archive", "archived"), ("task.delete", "deleted")] {
            assert_eq!(
                response(&catalog, "p", "t", method).await.unwrap(),
                Some(json!({"status":status,"taskId":"t"}))
            );
        }
        assert!(response(&catalog, "p", "t", "task.rename").await.is_err());
        assert!(
            response(&catalog, "p", "t", "task.read")
                .await
                .unwrap()
                .is_none()
        );
    }
}

/// 批量删除的日期为排他上界。未知字段或 null 必须拒绝，不能按无筛选处理。
pub struct ArchiveFilter(Option<jiff::Timestamp>);

impl ArchiveFilter {
    pub fn parse(input: &Value) -> Result<Self, CatalogError> {
        let fields = input.as_object().ok_or(CatalogError::InvalidMessage)?;
        if fields.is_empty() {
            return Ok(Self(None));
        }
        let value = input["updatedBefore"]
            .as_str()
            .filter(|s| {
                fields.len() == 1
                    && s.as_bytes()
                        .get(10)
                        .is_some_and(|c| matches!(c, b'T' | b't'))
            })
            .ok_or(CatalogError::InvalidMessage)?;
        Ok(Self(Some(
            value.parse().map_err(|_| CatalogError::InvalidMessage)?,
        )))
    }

    pub fn matches(&self, updated: &str) -> bool {
        self.0.is_none_or(|cutoff| {
            updated
                .parse::<jiff::Timestamp>()
                .is_ok_and(|timestamp| timestamp < cutoff)
        })
    }
}

#[test]
fn archive_filter_rejects_unknown_keys_and_preserves_exclusive_cutoff() {
    for input in [
        json!({"before":"2026-01-01"}),
        json!({"updatedBefore":null}),
        json!({"updatedBefore":"invalid"}),
    ] {
        assert!(ArchiveFilter::parse(&input).is_err());
    }
    let filter =
        ArchiveFilter::parse(&json!({"updatedBefore":"2026-01-01T08:00:00+08:00"})).unwrap();
    assert!(!filter.matches("2026-01-01T00:00:00Z"));
    assert!(!filter.matches("invalid"));
    assert!(filter.matches("2025-12-31T23:59:59Z"));
}
