use super::*;
use axum::{
    extract::{Path, Query},
    http::{Method, Uri},
    routing::{delete, put},
};
use codexly_service::valid_agent_engine;
use std::collections::HashMap;
type Params = HashMap<String, String>;
type Reply = Result<Json<Value>, Response>;

pub fn writes(router: Router<App>) -> Router<App> {
    router
        .route("/v1/acp/registry/install", post(registry))
        .route("/v1/acp/registry/remove", post(registry))
        .route("/v1/acp/registry/configuration", put(registry))
        .route("/v1/acp/agents/{engine}/providers", put(configure))
        .route(
            "/v1/acp/agents/{engine}/providers/{provider}",
            delete(disable),
        )
        .route(
            "/v1/acp/agents/{engine}/defaults",
            put(configure).patch(configure),
        )
        .route("/v1/acp/agents/{engine}/authenticate", post(configure))
        .route("/v1/acp/agents/{engine}/logout", post(logout))
        .route(
            "/v1/application-preferences/instructions",
            post(instructions).layer(DefaultBodyLimit::max(524288)),
        )
}
pub fn routes(router: Router<App>) -> Router<App> {
    router
        .route(
            "/v1/acp/agents/{engine}/authenticate/elicitation",
            post(configure),
        )
        .route("/v1/acp/agents/{engine}/history/import", post(import))
        .route(
            "/v1/application-preferences/instructions/targets",
            get(targets),
        )
}

async fn global(state: &Server, method: &'static str, params: Value) -> Reply {
    Ok(Json(host::call(state, method, params, Value::Null).await?))
}
async fn targets(State(state): State<App>) -> Reply {
    global(&state, "application.instructions.targets", json!({})).await
}
async fn instructions(State(state): State<App>, body: Input) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    global(&state, "application.instructions.save", input).await
}
async fn import(State(state): State<App>, Path(engine): Path<String>) -> Reply {
    if !valid_agent_engine(&engine) {
        return Err(invalid());
    }
    host::call(
        &state,
        "catalog.import",
        json!({"engine":engine}),
        Value::Null,
    )
    .await?;
    Ok(Json(json!({})))
}
async fn registry(State(state): State<App>, uri: Uri, body: Input) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    if !input["engine"].as_str().is_some_and(valid_agent_engine) {
        return Err(invalid());
    }
    if uri.path().ends_with("/configuration") {
        return global(&state, "agents.configure", json!({"registration":input})).await;
    }
    if input != json!({"engine":input["engine"]}) {
        return Err(invalid());
    }
    let op = if uri.path().ends_with("/install") {
        "agents.install"
    } else {
        "agents.remove"
    };
    global(&state, op, input).await
}

async fn logout(State(state): State<App>, Path(engine): Path<String>) -> Reply {
    if !valid_agent_engine(&engine) {
        return Err(invalid());
    }
    global(&state, "agent.logout", json!({"engine":engine})).await
}
async fn disable(
    State(state): State<App>,
    Path((engine, provider)): Path<(String, String)>,
) -> Reply {
    if !valid_agent_engine(&engine) || provider.encode_utf16().count() > 256 {
        return Err(invalid());
    }
    global(
        &state,
        "providers.disable",
        json!({"engine":engine,"providerId":provider}),
    )
    .await
}

// HTTP 路径决定允许调用的宿主方法，外部请求不能覆盖引擎、方法或作用域。
async fn configure(
    State(state): State<App>,
    Path(engine): Path<String>,
    uri: Uri,
    method: Method,
    body: Input,
) -> Reply {
    let Json(mut input) = body.map_err(|_| invalid())?;
    if !valid_agent_engine(&engine) || !input.is_object() || input.get("engine").is_some() {
        return Err(invalid());
    }
    let op = match uri.path().rsplit('/').next() {
        Some("authenticate") => "agent.authenticate",
        Some("elicitation") => {
            input = json!({"input":input});
            "agent.authElicitation"
        }
        Some("providers") => {
            input = json!({"config":input});
            "providers.set"
        }
        Some("defaults") if method == Method::PATCH && valid_config(&input) => {
            "settings.config.write"
        }
        Some("defaults")
            if method == Method::PUT
                && input["values"].is_object()
                && input == json!({"values":input["values"]}) =>
        {
            "settings.write"
        }
        _ => return Err(invalid()),
    };
    input["engine"] = json!(engine);
    global(&state, op, input).await
}
fn valid_config(v: &Value) -> bool {
    v["configId"].as_str().is_some_and(|s| !s.is_empty())
        && (v["value"].is_boolean() || v["value"].is_string())
        && v.as_object().is_some_and(|m| m.len() == 2)
}

pub async fn session(
    State(state): State<App>,
    Path(path): Path<Params>,
    uri: Uri,
    method: Method,
    body: Input,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    let mut input = if method == Method::GET {
        json!({})
    } else {
        body.map_err(|_| invalid())?.0
    };
    if !input.is_object() {
        return Err(invalid());
    }
    let op = match uri.path().rsplit('/').next() {
        Some("session") => "session.state.read",
        Some("config") if method == Method::GET => "session.config.read",
        Some("config") if valid_config(&input) => "session.config.write",
        Some("goal") => {
            let action = match (method, input["status"].as_str()) {
                (Method::DELETE, None) if input == json!({}) => "clear",
                (Method::PUT, Some(status)) if input == json!({"status":status}) => match status {
                    "paused" => "pause",
                    "active" => "resume",
                    _ => return Err(invalid()),
                },
                _ => return Err(invalid()),
            };
            input = json!({"action":action});
            "session.goal.control"
        }
        Some("rewind")
            if input["expectedTurnId"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 512)
                && input == json!({"expectedTurnId":input["expectedTurnId"]}) =>
        {
            "session.rewind"
        }
        Some("cancel") => {
            input = json!({"target":input});
            "session.background.cancel"
        }
        Some("resolve") => {
            if input["projectId"] != id
                || input["taskId"] != *task
                || input.get("requestId").is_some()
            {
                return Err(error(
                    StatusCode::CONFLICT,
                    "PENDING_REQUEST_MISMATCH",
                    "Pending request identity does not match",
                ));
            }
            input["requestId"] = json!(path["request"]);
            "request.resolve"
        }
        _ => return Err(invalid()),
    };
    input["taskId"] = json!(task);
    let scope = tasks::scope(&state, id, task).await?;
    let result = host::call(&state, op, input, scope).await?;
    Ok(Json(if op == "request.resolve" {
        json!({"request":result})
    } else {
        result
    }))
}
pub async fn output(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    let output = &path["output"];
    if output.len() != 36 || uuid::Uuid::parse_str(output).is_err() {
        return Err(invalid());
    }
    let cursor = q
        .get("cursor")
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or_else(invalid)?;
    let scope = tasks::scope(&state, id, task).await?;
    let result = host::call(
        &state,
        "command-output.read",
        json!({"taskId":task,"outputId":output,"cursor":cursor}),
        scope,
    )
    .await?;
    if result.is_null() {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({"message":"Command output unavailable"})),
        )
            .into_response());
    }
    Ok(Json(result))
}
