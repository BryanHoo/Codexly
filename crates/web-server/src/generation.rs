use super::*;
use axum::{
    extract::{Path, Query},
    http::Uri,
};
use codexly_service::generation;
use std::collections::HashMap;
type Params = HashMap<String, String>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commit {
    engine: Option<String>,
    repository: Option<String>,
    paths: Vec<String>,
    expected_snapshot: String,
}

pub async fn generate(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(query): Query<Params>,
    uri: Uri,
    body: Input,
) -> Result<Json<Value>, Response> {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let Json(body) = body.map_err(|_| invalid())?;
    let commit = uri.path().ends_with("/commit-message");
    let purpose = if commit { "commit" } else { "optimize" };
    let preferences = catalog::read(&state).await.map_err(|_| {
        error(
            StatusCode::BAD_GATEWAY,
            "PROVIDER_ERROR",
            "Cannot read preferences",
        )
    })?;
    if !generation::enabled(&preferences, purpose).map_err(|_| invalid())? {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "INVALID_REQUEST",
            "Application generation is disabled",
        ));
    }
    let (root, text, snapshot) = if commit {
        let input: Commit = serde_json::from_value(body).map_err(|_| invalid())?;
        if input
            .engine
            .is_some_and(|e| !matches!(e.as_str(), "codex" | "claude"))
            || input.paths.len() > 1000
        {
            return Err(invalid());
        }
        // 与提交共用所选文件、暂存区优先级和快照，拒绝由浏览器直接提供 diff。
        let root = workspace::root(&state, &path, &query).await?;
        let context = codexly_service::workspace::prepare_commit_message(
            &root,
            input.repository.as_deref(),
            &input.paths,
            &input.expected_snapshot,
        )
        .await
        .map_err(workspace::failure)?;
        (root, context.changes, Some(context.snapshot))
    } else {
        if body.as_object().is_none_or(|o| o.len() != 1) {
            return Err(invalid());
        }
        let project = submissions::project(&state, id).await?;
        (
            PathBuf::from(project["rootPath"].as_str().ok_or_else(invalid)?),
            body["text"].as_str().ok_or_else(invalid)?.to_owned(),
            None,
        )
    };
    let (scope, params) =
        generation::prepare(id, &root, purpose, &text, preferences).map_err(|_| invalid())?;
    let generated = host::call(&state, "application.generate", params, scope).await?;
    let text = generated
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 10000)
        .ok_or_else(|| {
            error(
                StatusCode::BAD_GATEWAY,
                "PROVIDER_ERROR",
                "Invalid generated text",
            )
        })?;
    Ok(Json(match snapshot {
        Some(snapshot) => json!({"message":text,"snapshot":snapshot}),
        None => json!({"text":text}),
    }))
}
