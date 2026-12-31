use super::error::AppError;
pub(super) use acp_task_creation::legacy_id as creation_id;
use codexly_service::{acp_task_creation, acp_workspace::Access, local_catalog::LocalCatalog};
use serde_json::Value;
use std::path::Path;

pub(super) async fn create(
    directory: &Path,
    catalog: &LocalCatalog,
    project: &str,
    engine: &str,
    key: &str,
) -> Result<Value, AppError> {
    create_with_workspace(directory, catalog, project, engine, key, None).await
}

pub(super) async fn create_with_workspace(
    directory: &Path,
    catalog: &LocalCatalog,
    project: &str,
    engine: &str,
    key: &str,
    workspace_path: Option<&str>,
) -> Result<Value, AppError> {
    if key.trim().is_empty() || key.len() > 128 {
        return Err(AppError::Acp("Invalid ACP task creation identity".into()));
    }
    Ok(acp_task_creation::create(
        &Access::Managed(directory),
        catalog,
        project,
        engine,
        &creation_id(project, key),
        workspace_path,
    )
    .await?)
}
