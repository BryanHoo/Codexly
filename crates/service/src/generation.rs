use crate::local_catalog::{CatalogError, application_preferences};
use serde_json::{Value, json};
use std::path::Path;

/// 两个入口都以 SQLite 中保存的偏好为准，兼容尚未写入生成开关的旧记录。
pub fn enabled(preferences: &Value, purpose: &str) -> Result<bool, CatalogError> {
    let field = match purpose {
        "title" => "autoTaskTitleEnabled",
        "optimize" => "promptOptimizationEnabled",
        "commit" => "commitMessageGenerationEnabled",
        _ => return Err(CatalogError::InvalidMessage),
    };
    let defaults = application_preferences::contract()?;
    Ok(preferences[field]
        .as_bool()
        .or(defaults["generationDefaults"][field].as_bool())
        == Some(true))
}

const OPTIMIZE_LIMIT: usize = 100_000;

pub fn valid_output(purpose: &str, text: &str) -> bool {
    let limit = if purpose == "optimize" {
        OPTIMIZE_LIMIT
    } else {
        10_000
    };
    !text.trim().is_empty() && text.encode_utf16().take(limit + 1).count() <= limit
}

pub fn validate_input(purpose: &str, text: &str) -> Result<(), CatalogError> {
    let limit = match purpose {
        "title" => 32_000,
        "optimize" => OPTIMIZE_LIMIT,
        "commit" => 524_288,
        _ => return Err(CatalogError::InvalidMessage),
    };
    if text.trim().is_empty() || text.encode_utf16().take(limit + 1).count() > limit {
        return Err(CatalogError::InvalidMessage);
    }
    Ok(())
}

pub fn prepare(
    project_id: &str,
    root: &Path,
    purpose: &str,
    text: &str,
    preferences: Value,
) -> Result<(Value, Value), CatalogError> {
    validate_input(purpose, text)?;
    if project_id.is_empty() || !root.is_absolute() {
        return Err(CatalogError::InvalidMessage);
    }
    let scope = json!({"id":project_id,"kind":if project_id=="temporary" {"temporary"}else{"project"},"rootPath":root,"runtimeWorkspaceRoots":[root]});
    Ok((
        scope,
        json!({"preferences":preferences,"request":{"purpose":purpose,"text":text}}),
    ))
}
