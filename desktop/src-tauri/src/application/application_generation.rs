use super::{error::AppError, state::AppState};
use crate::infrastructure::local_catalog::LocalCatalog;
use serde_json::{Value, json};
use std::path::Path;
use tauri::AppHandle;

/// 校验宿主标记和取消标识，缺省运行时走共享 ACP。
pub(super) fn validate(runtime: Option<&str>, request_id: Option<&str>) -> Result<(), AppError> {
    if request_id.is_some_and(|id| id.is_empty() || id.len() > 256) {
        return Err(AppError::Acp(
            "Invalid generation cancellation request".into(),
        ));
    }
    super::search_commands::require_acp(runtime)
}

pub(super) async fn read_enabled_preferences(
    directory: &Path,
    purpose: &str,
) -> Result<Value, AppError> {
    let field = match purpose {
        "title" => "autoTaskTitleEnabled",
        "optimize" => "promptOptimizationEnabled",
        "commit" => "commitMessageGenerationEnabled",
        _ => return Err(AppError::Acp("Invalid generation purpose".into())),
    };
    let catalog = LocalCatalog::at(directory)?;
    let preferences = super::application_preferences_commands::read(&catalog, directory).await?;
    let defaults = crate::infrastructure::local_catalog::application_preferences::contract()?;
    if preferences[field]
        .as_bool()
        .or(defaults["generationDefaults"][field].as_bool())
        != Some(true)
    {
        return Err(AppError::Acp("Application generation is disabled".into()));
    }
    Ok(preferences)
}

fn prepare(
    project_id: &str,
    root: &Path,
    purpose: &str,
    text: &str,
    preferences: Value,
) -> Result<(Value, Value), AppError> {
    let limit = match purpose {
        "title" | "optimize" => 32_000,
        "commit" => 524_288,
        _ => return Err(AppError::Acp("Invalid generation purpose".into())),
    };
    if project_id.is_empty()
        || !root.is_absolute()
        || text.trim().is_empty()
        || text.encode_utf16().take(limit + 1).count() > limit
    {
        return Err(AppError::Acp(
            "Invalid application generation request".into(),
        ));
    }
    let scope = json!({"id":project_id,"kind":if project_id=="temporary" {"temporary"}else{"project"},"rootPath":root,"runtimeWorkspaceRoots":[root]});
    Ok((
        scope,
        json!({"preferences":preferences,"request":{"purpose":purpose,"text":text}}),
    ))
}

/// root 必须已由项目 / Git 用例授权；偏好只从可信应用目录读取，不能接受前端副本。
pub(super) async fn generate(
    app: &AppHandle,
    state: &AppState,
    project_id: &str,
    root: &Path,
    purpose: &str,
    text: &str,
    preferences: Value,
) -> Result<String, AppError> {
    let (scope, params) = prepare(project_id, root, purpose, text, preferences)?;
    let result = state
        .acp
        .host
        .request(app, "application.generate", Some(scope), params)
        .await?;
    result
        .as_str()
        .filter(|text| {
            !text.trim().is_empty() && text.encode_utf16().take(10_001).count() <= 10_000
        })
        .map(str::to_owned)
        .ok_or_else(|| AppError::Acp("Invalid application generation output".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    async fn preparation_should_read_private_preferences_without_modifying_legacy_files() {
        let directory = tempfile::tempdir().unwrap();
        let legacy =
            br#"{"version":1,"global":{"defaultAgent":"codex","defaultModel":"old-model"}}"#;
        std::fs::write(directory.path().join("agent-settings.json"), legacy).unwrap();
        let catalog =
            crate::infrastructure::local_catalog::LocalCatalog::at(directory.path()).unwrap();
        let baseline = crate::infrastructure::local_catalog::application_preferences::contract()
            .unwrap()["defaults"]
            .clone();
        assert!(
            read_enabled_preferences(directory.path(), "optimize")
                .await
                .is_err()
        );
        catalog.call("app.preferences.patch",json!({"baseline":baseline,"changes":{"defaultAgent":"claude","defaultModel":null,"promptOptimizationEnabled":true,"promptOptimizationPrompt":"私有规则"}})).await.unwrap();
        let preferences = read_enabled_preferences(directory.path(), "optimize")
            .await
            .unwrap();
        let (scope, params) =
            prepare("p", directory.path(), "optimize", "输入", preferences).unwrap();
        assert_eq!(scope["rootPath"], directory.path().to_str().unwrap());
        assert_eq!(params["preferences"]["defaultAgent"], "claude");
        assert_eq!(
            params["preferences"]["defaultModel"],
            serde_json::Value::Null
        );
        assert_eq!(
            params["preferences"]["promptOptimizationPrompt"],
            "私有规则"
        );
        assert_eq!(
            params["request"],
            json!({"purpose":"optimize","text":"输入"})
        );
        assert_eq!(
            std::fs::read(directory.path().join("agent-settings.json")).unwrap(),
            legacy
        );
    }
}
