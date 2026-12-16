use super::*;
use axum::{
    extract::{Path, Query},
    http::{HeaderMap, Uri},
    routing::put,
};
use std::collections::HashMap;
type Params = HashMap<String, String>;
type Reply = Result<Response, Response>;

pub fn routes(app: Router<App>) -> Router<App> {
    app.route("/v1/settings", get(read))
        .route("/v1/projects/{id}/defaults", get(read))
        .route("/v1/projects/{id}/tasks/{task}/settings", get(read))
}
pub fn writes(app: Router<App>) -> Router<App> {
    app.route("/v1/settings", put(save))
        .route("/v1/projects/{id}/defaults", put(save))
        .route("/v1/projects/{id}/tasks/{task}/settings", put(save))
        .route(
            "/v1/projects/{id}/tasks/{task}/settings-and-defaults",
            put(save),
        )
        .route("/v1/projects/{id}/tasks/{task}/turns", post(save))
}
fn engine(query: &Params) -> Option<&str> {
    if query.keys().any(|k| k != "engine") {
        return None;
    }
    match query.get("engine").map(String::as_str) {
        None | Some("codex") => Some("codex"),
        Some("claude") => Some("claude"),
        _ => None,
    }
}
async fn storage(state: &Server, path: &Params, mut values: Value) -> Result<Value, Response> {
    let op = if values.is_null() {
        "settings.read"
    } else {
        "settings.write"
    };
    values["projectId"] = json!(path.get("id"));
    values["taskId"] = json!(path.get("task"));
    state.catalog.call(op, values).await.map_err(|_| {
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "PROVIDER_ERROR",
            "Settings storage unavailable",
        )
    })
}
async fn owner(state: &Server, path: &Params) -> Result<Value, Response> {
    if let Some(id) = path.get("id") {
        if id == "temporary" {
            return Err(missing());
        }
        submissions::project(state, id).await?;
        if let Some(task) = path.get("task") {
            return state
                .catalog
                .owned_task(id, task)
                .await
                .map_err(|_| error(StatusCode::NOT_FOUND, "TASK_NOT_FOUND", "Task not found"));
        }
    }
    Ok(Value::Null)
}
async fn models(state: &Server, agent: &str) -> Result<Vec<Value>, Response> {
    let mut page = host::call(state, "agent.models", json!({"engine":agent}), Value::Null).await?;
    let Value::Array(mut models) = page["data"].take() else {
        return Err(invalid());
    };
    models.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(models)
}
fn resolve(models: &[Value], value: &mut Value) -> Option<()> {
    let model = models
        .iter()
        .find(|m| m["id"] == value["model"])
        .or_else(|| models.iter().find(|m| m["isDefault"] == true))
        .or_else(|| models.first())?;
    value["model"] = model["id"].clone();
    let mut efforts: Vec<_> = model["supportedReasoningEfforts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| e["id"].as_str())
        .collect();
    efforts.sort_unstable();
    if !efforts.iter().any(|e| value["reasoningEffort"] == *e) {
        value["reasoningEffort"] = json!(
            efforts
                .iter()
                .find(|e| model["defaultReasoningEffort"] == **e)
                .or_else(|| efforts.first())
                .copied()
                .unwrap_or("")
        );
    }
    Some(())
}
const AGENT_FIELDS: [&str; 7] = [
    "approvalPolicy",
    "approvalsReviewer",
    "model",
    "modelContextWindow",
    "reasoningEffort",
    "sandboxMode",
    "fastMode",
];
fn fields(v: &Value, keys: &[&str]) -> Value {
    let mut out = json!({});
    for k in keys {
        if let Some(item) = v.get(k) {
            out[k] = item.clone();
        }
    }
    out
}
async fn effective(
    state: &Server,
    path: &Params,
    agent: &str,
    stored: &Value,
    models: &[Value],
) -> Result<Value, Response> {
    // 读取只做继承，不向数据库回填。Claude 会话不能继承 Codex 的授权或沙盒。
    if path.contains_key("task") && agent == "claude" {
        return Ok(if stored["task"]["engineOptions"]["engine"] == "claude" {
            stored["task"].clone()
        } else {
            json!({"model":"default","reasoningEffort":"","approvalPolicy":"on-request","approvalsReviewer":"user","sandboxMode":"workspace-write","engineOptions":{"engine":"claude","permissionMode":"default"}})
        });
    }
    let mut v = json!({"modelContextWindow":null,"approvalPolicy":"on-request","approvalsReviewer":"user","sandboxMode":"workspace-write","fastMode":false,"defaultAgent":agent,"defaultModel":if agent=="claude"{"haiku"}else{"gpt-6-luna"},"commitMessagePrompt":"","defaultOpenAppId":null,"followUpBehavior":"queue","pet":{"enabled":false,"selectedPetId":null}});
    if let Some(map) = stored["global"].as_object() {
        for (k, val) in map {
            v[k] = val.clone()
        }
    }
    if let Some(m) = models.iter().find(|m| m["isDefault"] == true) {
        v["model"] = m["id"].clone();
        v["reasoningEffort"] = m["defaultReasoningEffort"].clone();
    }
    if path.contains_key("id") {
        v = fields(&v, &AGENT_FIELDS);
        v.as_object_mut().unwrap().remove("modelContextWindow");
        if stored["project"].is_object() {
            v = stored["project"].clone()
        }
        if path.contains_key("task") {
            if stored["task"].is_object() {
                v = stored["task"].clone()
            }
            v.as_object_mut().unwrap().remove("fastMode");
        }
    } else if let Ok(prefs) = state.catalog.call("app.preferences.read", json!({})).await
        && matches!(prefs["defaultAgent"].as_str(), Some("codex" | "claude"))
    {
        v["defaultAgent"] = prefs["defaultAgent"].clone();
        if prefs["defaultModel"].is_string() {
            v["defaultModel"] = prefs["defaultModel"].clone()
        } else if v["defaultAgent"] == agent
            && let Some(m) = models.iter().find(|m| m["isDefault"] == true)
        {
            v["defaultModel"] = m["id"].clone()
        }
    }
    resolve(models, &mut v).ok_or_else(|| {
        error(
            StatusCode::BAD_GATEWAY,
            "PROVIDER_ERROR",
            "No Agent models are available",
        )
    })?;
    Ok(v)
}
async fn read(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(query): Query<Params>,
) -> Reply {
    let record = owner(&state, &path).await?;
    let agent = record["provider"]
        .as_str()
        .unwrap_or(engine(&query).ok_or_else(invalid)?);
    let stored = storage(&state, &path, Value::Null).await?;
    let models = if path.contains_key("task") && agent == "claude" {
        vec![]
    } else {
        models(&state, agent).await?
    };
    let settings = effective(&state, &path, agent, &stored, &models).await?;
    Ok(Json(json!({"settings":settings})).into_response())
}

async fn save(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(query): Query<Params>,
    uri: Uri,
    headers: HeaderMap,
    body: Input,
) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    let record = owner(&state, &path).await?;
    let agent = record["provider"]
        .as_str()
        .unwrap_or(engine(&query).ok_or_else(invalid)?);
    let turn = uri.path().ends_with("/turns");
    let both = uri.path().ends_with("/settings-and-defaults");
    let global = !path.contains_key("id");
    let task = path.contains_key("task");
    let method = if turn {
        "validate.turn"
    } else if task {
        "validate.task"
    } else if global {
        "validate.global"
    } else {
        "validate.project"
    };
    if both && (!input["fastMode"].is_boolean() || input.as_object().is_none_or(|m| m.len() != 2)) {
        return Err(invalid());
    }
    let data = if both { &input["settings"] } else { &input };
    if !data.is_object() || host::call(&state, method, data.clone(), Value::Null).await? != true {
        return Err(invalid());
    }
    let mut settings = if turn {
        fields(
            &input["options"],
            &[
                "approvalPolicy",
                "approvalsReviewer",
                "model",
                "reasoningEffort",
                "sandboxMode",
                "engineOptions",
            ],
        )
    } else {
        data.clone()
    };
    if let Some(options) = settings.get("engineOptions")
        && options["engine"] != agent
    {
        return Err(invalid());
    }
    let models = models(&state, agent).await?;
    let mut resolved = settings.clone();
    resolve(&models, &mut resolved).ok_or_else(invalid)?;
    if resolved != settings {
        return Err(invalid());
    }
    let mut updates = json!({});
    if global {
        // 对同一全局配置串行比较及写入。宿主拒绝权限或模型变更时，不能保存本地成功快照。
        let _guard = state.settings_write.lock().await;
        let stored = storage(&state, &path, Value::Null).await?;
        let current = effective(&state, &path, agent, &stored, &models).await?;
        if agent == "claude" {
            if let Some(previous) = stored["global"].as_object() {
                for name in AGENT_FIELDS {
                    if let Some(value) = previous.get(name) {
                        settings[name] = value.clone()
                    }
                }
            }
        } else {
            let mut changes = json!({});
            for key in AGENT_FIELDS {
                if current[key] != settings[key] {
                    changes[key] = settings[key].clone()
                }
            }
            if changes != json!({}) {
                host::call(
                    &state,
                    "agent.legacyDefaults",
                    json!({"engine":agent,"changes":changes}),
                    Value::Null,
                )
                .await?;
            }
        }
        storage(&state, &path, json!({"global":settings})).await?;
        return read(State(state.clone()), Path(path), Query(query)).await;
    }
    if task {
        if !turn
            && (settings.get("engineOptions").is_some()
                || record["status"] == "running"
                    && storage(&state, &path, Value::Null).await?["task"]["approvalsReviewer"]
                        != settings["approvalsReviewer"])
        {
            return Err(error(
                StatusCode::BAD_GATEWAY,
                "PROVIDER_ERROR",
                "Live permission control unavailable",
            ));
        }
        updates["task"] = settings.clone();
    }
    let mut response = json!({"settings":settings});
    if both {
        let mut defaults = settings.clone();
        defaults["fastMode"] = input["fastMode"].clone();
        response["defaults"] = defaults.clone();
        updates["project"] = defaults
    } else if !task {
        updates["project"] = settings
    }
    storage(&state, &path, updates).await?;
    if turn {
        let key = headers
            .get("idempotency-key")
            .and_then(|v| v.to_str().ok())
            .filter(|k| k.len() <= 128)
            .ok_or_else(invalid)?;
        let value=submissions::start(&state,&path["id"],key,json!({"type":"acp-prompt","taskId":path["task"],"input":input["input"],"engine":agent}),None).await?;
        return Ok((StatusCode::CREATED, Json(value)).into_response());
    }
    Ok(Json(response).into_response())
}
