#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Web,
    Desktop,
}

#[derive(Debug, thiserror::Error)]
pub enum PlanError {
    #[error(transparent)]
    LocalCatalog(#[from] crate::local_catalog::CatalogError),
    #[error(transparent)]
    Workspace(#[from] crate::workspace::WorkspaceError),
    #[error("ACP preview unavailable")]
    PreviewUnavailable,
    #[error("scheduled task input is invalid")]
    ScheduledTaskInvalid,
    #[error("filesystem request failed")]
    FilesystemRequestFailed,
    #[error("scheduled task was not found")]
    ScheduledTaskNotFound,
    #[error("Scheduled task configuration changed; reload before saving")]
    ScheduledTaskConfigConflict,
    #[error("scheduled task is already starting")]
    ScheduledTaskBusy,
    #[error("native request was cancelled")]
    RequestCancelled,
}

use crate::local_catalog::{LocalCatalog, valid_plan_definition};
use serde_json::{Value, json};
use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio_util::sync::CancellationToken;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveInput {
    definition: Value,
    resources: Vec<String>,
    expected_revision: u64,
    expected_state_revision: u64,
}
// 停用草稿保留旧定义，启用或手动运行时必须满足与即时发送一致的约束。
fn executable_prompt(prompt: &Value) -> bool {
    match (
        prompt["text"].as_str(),
        prompt["attachments"].as_array(),
        prompt["skills"].as_array(),
    ) {
        (Some(text), Some(attachments), Some(skills)) => {
            crate::workspace::valid_prompt(text, attachments, skills)
        }
        _ => false,
    }
}

fn validate(input: Value) -> Result<SaveInput, PlanError> {
    if serde_json::to_vec(&input)
        .map_err(|_| PlanError::ScheduledTaskInvalid)?
        .len()
        > 1048576
    {
        return Err(PlanError::ScheduledTaskInvalid);
    }
    let input: SaveInput =
        serde_json::from_value(input).map_err(|_| PlanError::ScheduledTaskInvalid)?;
    let mut tokens = std::collections::HashSet::new();
    if !valid_plan_definition(&input.definition)
        || input.definition["name"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
        || input.expected_revision > 9_007_199_254_740_991
        || input.expected_state_revision > 9_007_199_254_740_991
        || input.resources.len() > crate::workspace::MAX_ATTACHMENT_REFS
        || input.resources.iter().any(|token| {
            token.is_empty() || token.encode_utf16().count() > 128 || !tokens.insert(token)
        })
    {
        return Err(PlanError::ScheduledTaskInvalid);
    }
    Ok(input)
}
fn require_plan(value: Value) -> Result<Value, PlanError> {
    if value.is_null() {
        Err(PlanError::ScheduledTaskNotFound)
    } else {
        Ok(value)
    }
}

fn key(source: Source, id: &str) -> Result<Value, PlanError> {
    if id.is_empty() || id.encode_utf16().count() > 256 {
        return Err(PlanError::ScheduledTaskInvalid);
    }
    Ok(json!({"source":source,"scheduleId":id}))
}
fn check_cancelled(cancel: &CancellationToken) -> Result<(), PlanError> {
    if cancel.is_cancelled() {
        Err(PlanError::RequestCancelled)
    } else {
        Ok(())
    }
}

pub struct AcpPlanService {
    source: Source,
    standalone: Option<PathBuf>,
    directory: PathBuf,
    catalog: LocalCatalog,
    wake: Arc<dyn Fn() + Send + Sync>,
}
impl AcpPlanService {
    pub fn new(
        directory: &Path,
        catalog: LocalCatalog,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        Self {
            source: Source::Desktop,
            standalone: None,
            directory: directory.to_owned(),
            catalog,
            wake: Arc::new(wake),
        }
    }
    pub fn web(
        directory: &Path,
        standalone: &Path,
        catalog: LocalCatalog,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        Self {
            source: Source::Web,
            standalone: Some(standalone.to_owned()),
            ..Self::new(directory, catalog, wake)
        }
    }
    pub async fn list(
        &self,
        after: Option<String>,
        limit: Option<u32>,
    ) -> Result<Value, PlanError> {
        let limit = limit.unwrap_or(20);
        if !(1..=100).contains(&limit)
            || after
                .as_ref()
                .is_some_and(|s| s.encode_utf16().take(257).count() > 256)
        {
            return Err(PlanError::ScheduledTaskInvalid);
        }
        // 来源由可信入口绑定。历史计划的领取键和资源归属依赖该字段，不能由请求覆盖。
        let mut input = json!({"source":self.source,"limit":limit});
        if let Some(after) = after {
            input["after"] = json!(after);
        }
        Ok(self.catalog.call("acp.plan.list", input).await?)
    }

    pub async fn history(&self, id: &str) -> Result<Value, PlanError> {
        // 项目移除后仍可查看运行记录，不加载附件或启动智能体。
        require_plan(
            self.catalog
                .call("acp.plan.history", key(self.source, id)?)
                .await?,
        )
    }

    pub async fn require(&self, id: &str) -> Result<Value, PlanError> {
        require_plan(self.read(id).await?)
    }

    // 创建及暂存资源时允许计划尚未保存。用户读取详情、历史和运行时统一报告计划不存在。
    pub async fn read(&self, id: &str) -> Result<Value, PlanError> {
        Ok(self
            .catalog
            .call("acp.plan.view", key(self.source, id)?)
            .await?)
    }
    async fn project_root(&self, project: &str) -> Result<PathBuf, PlanError> {
        // 目录只来自授权目录或应用临时工作区设置，不能接受计划中的路径覆盖。
        let path = if project == "temporary" {
            if let Some(root) = &self.standalone {
                root.clone()
            } else {
                let root = crate::temporary_workspace_settings::read_root(&self.directory)
                    .await
                    .map_err(|_| PlanError::FilesystemRequestFailed)?;
                tokio::fs::create_dir_all(&root)
                    .await
                    .map_err(|_| PlanError::FilesystemRequestFailed)?;
                root
            }
        } else {
            let entry = self
                .catalog
                .call("project.read", json!({"id":project}))
                .await?;
            PathBuf::from(
                entry["path"]
                    .as_str()
                    .ok_or(PlanError::FilesystemRequestFailed)?,
            )
        };
        let path = tokio::fs::canonicalize(path)
            .await
            .map_err(|_| PlanError::FilesystemRequestFailed)?;
        if !tokio::fs::metadata(&path)
            .await
            .map_err(|_| PlanError::FilesystemRequestFailed)?
            .is_dir()
        {
            return Err(PlanError::FilesystemRequestFailed);
        }
        Ok(path)
    }
    /// 预览及日历解析不持有数据库锁；最终检查双修订，不能覆盖正在被领取的计划。
    pub async fn save<F, Fut, C>(
        &self,
        id: &str,
        input: Value,
        preview: F,
        now: C,
        cancel: &CancellationToken,
    ) -> Result<Value, PlanError>
    where
        F: FnOnce(String, String, Value) -> Fut,
        Fut: Future<Output = Result<Value, PlanError>>,
        C: Fn() -> i64,
    {
        key(self.source, id)?;
        let input = validate(input)?;
        check_cancelled(cancel)?;
        let before = self.read(id).await?;
        let definition = &input.definition;
        if before["revision"].as_u64().unwrap_or(0) != input.expected_revision
            || before["state"]["revision"].as_u64().unwrap_or(0) != input.expected_state_revision
            || (!before.is_null() && before["definition"]["projectId"] != definition["projectId"])
        {
            return Err(PlanError::ScheduledTaskConfigConflict);
        }
        if before["canEdit"] == false {
            return Err(PlanError::ScheduledTaskBusy);
        }
        let project = definition["projectId"]
            .as_str()
            .ok_or(PlanError::ScheduledTaskInvalid)?;
        let root = self.project_root(project).await?;
        let enabled = definition["enabled"] == true;
        if enabled {
            if !executable_prompt(&definition["prompt"]) {
                return Err(PlanError::ScheduledTaskInvalid);
            }
            if before["definition"]["enabled"] != true
                || before["definition"]["engine"] != definition["engine"]
                || before["definition"]["values"] != definition["values"]
            {
                check_cancelled(cancel)?;
                let checked = preview(
                    project.to_owned(),
                    definition["engine"]
                        .as_str()
                        .ok_or(PlanError::ScheduledTaskInvalid)?
                        .to_owned(),
                    definition["values"].clone(),
                )
                .await?;
                let options = checked["configOptions"]
                    .as_array()
                    .ok_or(PlanError::ScheduledTaskInvalid)?;
                if !definition["values"]
                    .as_object()
                    .ok_or(PlanError::ScheduledTaskInvalid)?
                    .iter()
                    .all(|(id, value)| {
                        options.iter().any(|option| {
                            option["id"].as_str() == Some(id.as_str())
                                && option["currentValue"] == *value
                        })
                    })
                {
                    return Err(PlanError::ScheduledTaskInvalid);
                }
            }
        }
        let next = if !enabled {
            Value::Null
        } else if before["definition"]["enabled"] == true
            && !before["state"].is_null()
            && before["state"]["definitionRevision"] == before["revision"]
            && before["definition"]["schedule"] == definition["schedule"]
        {
            before["state"]["nextRunAt"].clone()
        } else {
            let schedule: crate::scheduled_task::ScheduledTaskSchedule =
                serde_json::from_value(definition["schedule"].clone())
                    .map_err(|_| PlanError::ScheduledTaskInvalid)?;
            let time = now();
            let dates=tokio::task::spawn_blocking(move|| {
                    if matches!(&schedule,crate::scheduled_task::ScheduledTaskSchedule::Once{at_unix_ms} if *at_unix_ms<=time){return Err(PlanError::ScheduledTaskInvalid);}
                    crate::scheduled_tasks::resolve_schedule_runs(&schedule,time,1).map_err(|_|PlanError::ScheduledTaskInvalid)
                }).await.map_err(|_|PlanError::ScheduledTaskInvalid)??;
            json!(dates.first())
        };
        if self.project_root(project).await? != root {
            return Err(PlanError::ScheduledTaskConfigConflict);
        }
        check_cancelled(cancel)?;
        let saved=self.catalog.call("acp.plan.commit",json!({"source":self.source,"scheduleId":id,"definition":definition,"resources":input.resources,"expectedRevision":input.expected_revision,"expectedStateRevision":input.expected_state_revision,"nextRunAt":next})).await?;
        if saved.is_null() {
            return Err(PlanError::ScheduledTaskConfigConflict);
        }
        // 唤醒端口仅发送 Notify 提示；持久提交不依赖调度循环是否已经启动。
        (self.wake)();
        Ok(saved)
    }
    pub async fn run_now(
        &self,
        id: &str,
        revision: u64,
        state_revision: u64,
        run_id: &str,
        cancel: &CancellationToken,
    ) -> Result<Value, PlanError> {
        if [revision, state_revision]
            .iter()
            .any(|n| !(1..=9_007_199_254_740_991).contains(n))
            || run_id.is_empty()
            || run_id.encode_utf16().take(257).count() > 256
        {
            return Err(PlanError::ScheduledTaskInvalid);
        }
        let view = self.require(id).await?;
        let prompt = &view["definition"]["prompt"];
        if !executable_prompt(prompt) {
            return Err(PlanError::ScheduledTaskInvalid);
        }
        let project = view["definition"]["projectId"]
            .as_str()
            .ok_or(PlanError::ScheduledTaskInvalid)?;
        self.project_root(project).await?;
        check_cancelled(cancel)?;
        // 将手动领取交给常规恢复循环，IPC 结束后也能继续执行。
        let run = self
            .catalog
            .call(
                "acp.plan.claimRef",
                json!({
                    "source": self.source, "scheduleId": id, "runId": run_id,
                    "expectedRevision": revision, "expectedStateRevision": state_revision,
                    "nextRunAt": null, "now": jiff::Timestamp::now().as_millisecond(), "manual": true,
                }),
            )
            .await?;
        if run.is_null() {
            return Err(PlanError::ScheduledTaskConfigConflict);
        }
        (self.wake)();
        Ok(json!({"runId":run_id}))
    }
    pub async fn delete(&self, id: &str, revision: u64) -> Result<bool, PlanError> {
        if !(1..=9_007_199_254_740_991).contains(&revision) {
            return Err(PlanError::ScheduledTaskInvalid);
        }
        let mut request = key(self.source, id)?;
        request["expectedRevision"] = json!(revision);
        let deleted = self.catalog.call("acp.plan.delete", request).await? == true;
        if deleted {
            (self.wake)();
        }
        Ok(deleted)
    }
    pub async fn stage(
        &self,
        id: &str,
        project: &str,
        attachment: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value, PlanError> {
        if project.is_empty() || project.encode_utf16().take(129).count() > 128 {
            return Err(PlanError::ScheduledTaskInvalid);
        }
        let before = self.read(id).await?;
        if !before.is_null() && before["definition"]["projectId"] != project {
            return Err(PlanError::ScheduledTaskConfigConflict);
        }
        if before["canEdit"] == false {
            return Err(PlanError::ScheduledTaskBusy);
        }
        self.project_root(project).await?;
        super::acp_plan_resources::stage(
            self.source,
            &self.directory,
            &self.catalog,
            id,
            project,
            attachment,
            cancel,
        )
        .await
    }
}
#[cfg(test)]
#[path = "acp_plan_service_tests.rs"]
mod tests;

/// 每次运行只有将 claimed 原子改为 unknown 的进程能发送。崩溃恢复只读取回执。
pub async fn acquire(
    catalog: &LocalCatalog,
    source: Source,
    id: &str,
    run_id: &str,
) -> Result<(Value, bool), PlanError> {
    let lookup = json!({"source":source,"scheduleId":id,"runId":run_id});
    let mut run = catalog.call("acp.plan.readRun", lookup.clone()).await?;
    if run.is_null() || matches!(run["status"].as_str(), Some("started" | "failed")) {
        return Ok((run, false));
    }
    let owned = if run["status"] == "claimed" {
        let claimed=catalog.call("acp.plan.finish",json!({"source":source,"scheduleId":id,"runId":run_id,"expectedStatus":"claimed","status":"unknown","taskId":run["taskId"],"error":"ACP execution outcome is pending"})).await?;
        if claimed.is_null() {
            run = catalog.call("acp.plan.readRun", lookup).await?;
            false
        } else {
            run = claimed;
            true
        }
    } else {
        false
    };
    if run["status"] != "unknown" {
        return Ok((run, false));
    }
    Ok((run, owned))
}
