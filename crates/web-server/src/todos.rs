use super::*;
use axum::{extract::Path, http::Method};
use std::collections::HashMap;

fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "PROVIDER_ERROR",
        "Project todo storage unavailable",
    )
}

pub async fn list(
    State(state): State<App>,
    Path(project): Path<String>,
) -> Result<Json<Value>, Response> {
    if project == "temporary" {
        return Err(missing());
    }
    submissions::project(&state, &project).await?;
    Ok(Json(
        state
            .catalog
            .call("todo.list", json!({"projectId":project}))
            .await
            .map_err(|_| unavailable())?,
    ))
}

pub async fn write(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    method: Method,
    body: Input,
) -> Result<Response, Response> {
    let project = catalog::scope(&path).ok_or_else(missing)?;
    submissions::project(&state, project).await?;
    let Json(body) = body.map_err(|_| invalid())?;
    let op = if method == Method::DELETE {
        "todo.delete"
    } else if method == Method::PUT {
        "todo.update"
    } else if path.contains_key("todo") {
        "todo.import"
    } else {
        "todo.create"
    };
    let id = path
        .get("todo")
        .cloned()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let mut input = json!({"projectId":project,"id":id});
    if matches!(op, "todo.delete" | "todo.update") {
        if body
            .as_object()
            .is_none_or(|v| v.len() != if op == "todo.delete" { 1 } else { 2 })
        {
            return Err(invalid());
        }
        input["expectedVersion"] = json!(
            body["expectedVersion"]
                .as_i64()
                .filter(|n| *n > 0)
                .ok_or_else(invalid)?
        );
    }
    if op != "todo.delete" {
        let draft = if op == "todo.update" {
            &body["draft"]
        } else {
            &body
        };
        let files = draft["attachments"]
            .as_array()
            .filter(|a| a.len() <= codexly_service::workspace::MAX_ATTACHMENT_REFS)
            .ok_or_else(invalid)?;
        for file in files {
            let key = file["id"].as_str().ok_or_else(invalid)?;
            let (mut item, _, _) = attachments::lookup(&state, project, key).await?;
            item["id"] = json!(key);
            if item != *file {
                return Err(invalid());
            }
        }
        input["draft"] = draft.clone();
    }
    let result = state.catalog.call(op, input).await.map_err(|e| {
        if matches!(
            e,
            codexly_service::local_catalog::CatalogError::InvalidMessage
        ) {
            invalid()
        } else {
            unavailable()
        }
    })?;
    if let Some(kind) = result["error"].as_str() {
        return Err(if kind == "PROJECT_TODO_CHANGED" {
            error(StatusCode::CONFLICT, kind, "Project todo changed")
        } else if kind == "ATTACHMENT_NOT_FOUND" {
            error(StatusCode::NOT_FOUND, kind, "Attachment not found")
        } else {
            error(StatusCode::NOT_FOUND, kind, "Project or todo not found")
        });
    }
    let _ = state
        .events
        .send(json!({"type":"project-todos.changed","projectId":project}));
    Ok((
        if op == "todo.create" {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(result),
    )
        .into_response())
}
