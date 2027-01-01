use crate::local_catalog::{CatalogError, LocalCatalog, sidebar::map_task};
use serde_json::{Value, json};

/// 接续只信任同项目来源任务的工作目录。临时任务由后台分配独立目录。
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

// 协议字符串按前端的 UTF-16 单元计数。预览、首次提交、会话更新和定时计划共用同一边界。
fn valid_config_pair(id: &str, value: &Value) -> bool {
    !id.is_empty()
        && id.encode_utf16().take(257).count() <= 256
        && (value.is_boolean()
            || value
                .as_str()
                .is_some_and(|v| v.encode_utf16().take(16385).count() <= 16384))
}

pub fn valid_config_change(input: &Value) -> bool {
    input["configId"]
        .as_str()
        .is_some_and(|id| valid_config_pair(id, &input["value"]))
}

pub fn valid_config_values(values: &Value) -> bool {
    values.as_object().is_some_and(|values| {
        values
            .iter()
            .all(|(key, value)| valid_config_pair(key, value))
    })
}

pub fn valid_prompt_config(input: &Value) -> bool {
    // Web 首发以 null 表示沿用默认值，旧版重试的指纹也保留这个字段。宿主请求会省略它。
    input
        .get("initialConfig")
        .is_none_or(|v| (v.is_null() && input.get("taskId").is_none()) || valid_config_values(v))
        && input.get("configOverrides").is_none_or(valid_config_values)
}

pub fn validate(method: &str, params: &Value) -> Result<(), CatalogError> {
    let keys: &[&str] = match method {
        "session.rewind" => &["taskId", "expectedTurnId"],
        "session.config.write" => &["taskId", "configId", "value"],
        "session.goal.control" => &["taskId", "action"],
        "session.background.cancel" => &["taskId", "target"],
        "task.fork" => &["taskId", "lastTurnId", "lastItemId", "idempotencyKey"],
        "task.pin" => &["taskId", "pinned"],
        "task.rename" => &["taskId", "title", "expectedTitle"],
        "task.archive" | "task.unarchive" => &["taskId"],
        "task.delete" => &["taskId", "archivedFilter"],
        _ => return Ok(()),
    };
    let valid_keys = params
        .as_object()
        .is_some_and(|values| values.keys().all(|key| keys.contains(&key.as_str())));
    let valid_input = match method {
        "session.rewind" => params["expectedTurnId"]
            .as_str()
            .is_some_and(|id| !id.trim().is_empty() && id.encode_utf16().take(513).count() <= 512),
        "session.goal.control" => matches!(
            params["action"].as_str(),
            Some("pause" | "resume" | "clear")
        ),
        "session.config.write" => valid_config_change(params),
        "session.background.cancel" => {
            let target = &params["target"];
            matches!(target["kind"].as_str(), Some("terminal" | "tool_call"))
                && target["id"].as_str().is_some_and(|id| {
                    !id.is_empty() && id.encode_utf16().take(1025).count() <= 1024
                })
                && target.as_object().is_some_and(|obj| obj.len() == 2)
        }
        "task.fork" => {
            let valid_text = |key: &str, limit: usize| {
                params[key].as_str().is_some_and(|text| {
                    !text.trim().is_empty() && text.encode_utf16().take(limit + 1).count() <= limit
                })
            };
            valid_text("idempotencyKey", 128)
                && (params.get("lastTurnId").is_none() || valid_text("lastTurnId", 1024))
                && (params.get("lastItemId").is_none()
                    || (valid_text("lastTurnId", 1024) && valid_text("lastItemId", 2048)))
        }
        "task.delete" => params
            .get("archivedFilter")
            .is_none_or(|filter| ArchiveFilter::parse(filter).is_ok()),
        "task.pin" => params["pinned"].is_boolean(),
        // 与前端及共享 Schema 的 UTF-16 长度一致，不把表情字符算成单个单元。
        "task.rename" => {
            params["title"].as_str().is_some_and(|title| {
                !title.trim().is_empty() && title.encode_utf16().take(201).count() <= 200
            }) && params
                .get("expectedTitle")
                .is_none_or(|value| value.as_str().is_some_and(|title| !title.is_empty()))
        }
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

    #[test]
    fn configuration_and_session_commands_use_protocol_limits() {
        assert!(valid_prompt_config(&json!({"initialConfig":null})));
        assert!(!valid_prompt_config(
            &json!({"taskId":"t","initialConfig":null})
        ));
        assert!(!valid_prompt_config(&json!({"configOverrides":null})));
        assert!(valid_prompt_config(
            &json!({"initialConfig":{"model":"😀".repeat(8192)}})
        ));
        assert!(!valid_prompt_config(
            &json!({"configOverrides":{"model":"😀".repeat(8193)}})
        ));
        assert!(
            validate(
                "session.config.write",
                &json!({"taskId":"t","configId":"enabled","value":false})
            )
            .is_ok()
        );
        assert!(
            validate(
                "session.rewind",
                &json!({"taskId":"t","expectedTurnId":"😀".repeat(257)})
            )
            .is_err()
        );
        assert!(
            validate(
                "session.background.cancel",
                &json!({"taskId":"t","target":{"kind":"terminal","id":"x","extra":true}})
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn bulk_deletion_preserves_scope_cutoff_and_individual_failures_across_pages() {
        let directory = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(directory.path()).unwrap();
        for i in 1..=102 {
            catalog.call("task.put",json!({"id":i.to_string(),"projectId":null,"title":"t","cwd":"/work","provider":"codex","sessionId":null,"updatedAt":i,"pinned":i%2==0,"archived":true,"status":"idle"})).await.unwrap();
        }
        let cutoff = json!({"updatedBefore":"1970-01-01T00:01:42Z"});
        let (deleted, failed) = delete_archived(&catalog, "temporary", &cutoff, |id, params| {
            assert_eq!(params, json!({"taskId":id,"archivedFilter":cutoff}));
            async move { id != "2" }
        })
        .await
        .unwrap();
        assert_eq!(failed, 1);
        assert_eq!(deleted.len(), 100);
        assert!(deleted.iter().any(|id| id == "1"));
        assert!(deleted.iter().all(|id| id != "102" && id != "2"));
        assert!(
            delete_archived(&catalog, "temporary", &Value::Null, |_, _| async {
                panic!()
            })
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn management_response_should_wrap_authoritative_catalog_and_preserve_identity() {
        let directory = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(directory.path()).unwrap();
        catalog.call("project.put", json!({"id":"p","name":"项目","path":directory.path().to_string_lossy(),"createdAt":"2026-11-12T00:00:00Z"})).await.unwrap();
        for engine in ["codex", "acp-fixture"] {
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
        catalog.call("task.put", json!({"id":"temporary-task","provider":"acp-fixture","projectId":null,"sessionId":"native-history",
            "cwd":cwd,"title":"临时历史","updatedAt":1,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
        let result = response(&catalog, "temporary", "temporary-task", "task.rename")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result["task"]["projectId"], "temporary");
        assert_eq!(result["task"]["workspacePath"], cwd);
        assert_eq!(result["task"]["engine"], "acp-fixture");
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

/// 先完整读取候选集，再串行投递；真正删除时由目录在写事务内重新检查同一条件。
/// 只返回确实删除成功的 ID，供桌面释放对应订阅，失败不影响其余条目。
pub async fn delete_archived<F: Future<Output = bool>>(
    catalog: &LocalCatalog,
    project: &str,
    input: &Value,
    delete: impl Fn(String, Value) -> F,
) -> Result<(Vec<String>, usize), CatalogError> {
    let filter = ArchiveFilter::parse(input)?;
    let tasks = catalog
        .task_catalog(crate::sidebar::ListTasksInput {
            project_id: project.to_owned(),
            archived: Some(true),
            ..Default::default()
        })
        .await?;
    let mut deleted = Vec::new();
    let mut failed = 0;
    for task in tasks {
        if !filter.matches(&task.updated_at) {
            continue;
        }
        let params = json!({"taskId":task.id,"archivedFilter":input});
        if delete(task.id.clone(), params).await {
            deleted.push(task.id);
        } else {
            failed += 1;
        }
    }
    Ok((deleted, failed))
}
