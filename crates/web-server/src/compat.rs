//! ACP 没有旧版账号、引擎配置和历史压缩端口。保留旧客户端的校验顺序，不能伪造已登录或已写入。
use super::*;
use axum::{
    extract::{Path, Query},
    http::{Method, Uri},
    routing::put,
};
use std::collections::HashMap;

pub fn routes(app: Router<App>) -> Router<App> {
    app.route("/v1/provider-connection", get(connection))
        .route("/v1/engines/{engine}", get(engine))
        .route("/v1/engines/{engine}/settings", get(engine))
        .route("/v1/projects/{id}/skills", get(skills))
}
pub fn writes(app: Router<App>) -> Router<App> {
    app.route("/v1/engines/{engine}/settings", put(change))
        .route(
            "/v1/engines/{engine}/connection",
            put(change).delete(change),
        )
        .route("/v1/provider-connection/logout", post(change))
        .route("/v1/provider-connection/official-login", post(change))
        .route(
            "/v1/provider-connection/official-login/cancel",
            post(change),
        )
        .route("/v1/provider-connection/custom", put(change))
        .route("/v1/history/compress", post(compress))
}
async fn connection() -> Response {
    error(
        StatusCode::BAD_GATEWAY,
        "PROVIDER_ERROR",
        "Use ACP authentication and provider settings",
    )
}
fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "PROVIDER_ERROR",
        "Engine is unavailable",
    )
}
async fn engine(
    State(state): State<App>,
    Path(engine): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
) -> Response {
    if !codexly_service::valid_agent_engine(&engine) || query.keys().any(|k| k != "projectId") {
        return invalid();
    }
    if let Some(id) = query.get("projectId") {
        if id.is_empty() {
            return invalid();
        }
        if let Err(e) = submissions::project(&state, id).await {
            return e;
        }
    }
    if engine == "codex" && !uri.path().ends_with("/settings") {
        connection().await
    } else {
        unavailable()
    }
}
async fn skills(State(state): State<App>, Path(id): Path<String>) -> Result<Json<Value>, Response> {
    let scope = tasks::workspace_scope(&state, &id, None).await?;
    host::call(&state, "project.skills", json!({}), scope)
        .await
        .map(Json)
}
async fn compress(input: Input) -> Response {
    if !matches!(input,Ok(Json(v)) if v==json!({})) {
        return invalid();
    }
    (StatusCode::SERVICE_UNAVAILABLE,Json(json!({"code":"PROVIDER_ERROR","message":"History compression is unavailable","retryable":true}))).into_response()
}
fn text(v: &Value, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.chars().count() <= max)
}
fn custom(v: &Value) -> bool {
    text(&v["baseUrl"], 2048)
        && v.as_object().is_some_and(|map| {
            map.iter().all(|(key, val)| match key.as_str() {
                "baseUrl" => true,
                "authType" => matches!(val.as_str(), Some("apiKey" | "authToken" | "auto")),
                "apiKey" => text(val, 16384),
                "models" => val.as_array().is_some_and(|a| {
                    a.len() <= 1000
                        && a.iter().all(|m| {
                            m.as_object().is_some_and(|o| o.len() == 2)
                                && ["id", "name"].iter().all(|k| {
                                    text(&m[k], 256)
                                        && m[k].as_str().is_some_and(|s| !s.trim().is_empty())
                                })
                        })
                }),
                _ => false,
            })
        })
}
async fn change(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    method: Method,
    uri: Uri,
    input: Input,
) -> Response {
    let engine = path.get("engine");
    if engine.is_some_and(|e| !codexly_service::valid_agent_engine(e)) {
        return invalid();
    }
    if method == Method::DELETE {
        return unavailable();
    }
    let Ok(Json(v)) = input else { return invalid() };
    let valid = match uri.path().rsplit('/').next() {
        Some("custom" | "connection") => custom(&v),
        Some("cancel") => text(&v["loginId"], 256) && v == json!({"loginId":v["loginId"]}),
        Some("settings") => match host::call(&state, "validate.claude", v, Value::Null).await {
            Ok(value) => value == true,
            Err(e) => return e,
        },
        _ => v == json!({}),
    };
    if !valid {
        return invalid();
    }
    if engine.is_some() {
        unavailable()
    } else {
        connection().await
    }
}
