use super::*;
use axum::{
    Extension,
    extract::{Path, Query},
    http::{HeaderMap, Method},
};
use std::collections::HashMap;

fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "PROVIDER_ERROR",
        "Project todo storage unavailable",
    )
}

// 用户第一次打开待办时才访问历史偏好。旧版 WebView 可能稍后才完成迁移，文件缺失时仍允许读取现有待办。
async fn import_drafts(state: &Server) -> Result<(), Response> {
    let imported = state
        .legacy_drafts
        .get_or_try_init(|| async {
            // 不让受损的偏好文件阻断已入库的待办。初次读取和并发写入共享一次解析。
            let Ok(Some(preferences)) = codexly_service::app_storage::read_existing_preferences(
                &state.config.application_directory,
            )
            .await
            else {
                return Err(None);
            };
            state
                .catalog
                .import_project_drafts(preferences)
                .await
                .map_err(Some)
        })
        .await;
    if let Err(Some(_)) = imported {
        return Err(unavailable());
    }
    Ok(())
}

pub async fn list(
    State(state): State<App>,
    Path(project): Path<String>,
) -> Result<Json<Value>, Response> {
    if project == "temporary" {
        return Err(missing());
    }
    submissions::project(&state, &project).await?;
    import_drafts(&state).await?;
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
    Query(query): Query<HashMap<String, String>>,
    Extension(digest): Extension<[u8; 32]>,
    headers: HeaderMap,
    method: Method,
    body: Input,
) -> Result<Response, Response> {
    let project = catalog::scope(&path).ok_or_else(missing)?;
    submissions::project(&state, project).await?;
    import_drafts(&state).await?;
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
    let mut input =
        json!({"projectId":project, "changeOnly":query.get("view").is_some_and(|v| v == "change")});
    if let Some(todo) = path.get("todo") {
        input["id"] = json!(todo);
    } else {
        let key = headers
            .get("idempotency-key")
            .and_then(|value| value.to_str().ok())
            .ok_or_else(invalid)?;
        input["id"] = json!(mutations::scoped_id("todo", project, key));
        input["fingerprint"] = json!(codexly_service::encoding::encode_lower_hex(digest));
    }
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
        return Err(if kind == "IDEMPOTENCY_CONFLICT" {
            submissions::conflict()
        } else if kind == "PROJECT_TODO_CHANGED" {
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
