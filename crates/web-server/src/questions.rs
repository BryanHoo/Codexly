use super::*;
use axum::extract::Path;
use codexly_service::{encoding::encode_lower_hex, local_catalog::questions::collect};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

type Params = HashMap<String, String>;
type Reply = Result<Json<Value>, Response>;

fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "PROVIDER_ERROR",
        "Question storage unavailable",
    )
}
fn unknown() -> Response {
    error(
        StatusCode::CONFLICT,
        "SUBMISSION_OUTCOME_UNKNOWN",
        "Answer delivery outcome is unknown",
    )
}
fn resolved() -> Response {
    error(
        StatusCode::CONFLICT,
        "ASYNC_QUESTION_RESOLVED",
        "Question is already resolved",
    )
}

async fn sync(state: &Server, path: &Params, dismiss: Value) -> Result<Value, Response> {
    let project = catalog::scope(path).ok_or_else(missing)?;
    let task = &path["task"];
    let scope = tasks::scope(state, project, task).await?;
    let snapshot = host::call(state, "task.read", json!({"taskId":task}), scope).await?;
    let turns = snapshot["snapshot"]["turns"]
        .as_array()
        .ok_or_else(unavailable)?;
    let mut found = collect(turns).map_err(|_| unavailable())?;
    if !found.groups.is_empty() {
        // 旧偏好可能稍后才由首个桌面窗口导入。缺失时不缓存空结果，文件存在后只解析一次。
        let legacy = state
            .legacy_questions
            .get_or_try_init(|| async {
                let preferences = codexly_service::app_storage::read_existing_preferences(
                    &state.config.application_directory,
                )
                .await
                .map_err(|_| ())?
                .ok_or(())?;
                Ok::<_, ()>(codexly_service::local_catalog::questions::Legacy::read(
                    preferences,
                ))
            })
            .await;
        if let Ok(legacy) = legacy {
            legacy.restore(project, task, &mut found);
        }
    }
    let mut closed: Vec<_> = found.closed.iter().map(String::as_str).collect();
    closed.extend(
        dismiss
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str),
    );
    let page = state
        .catalog
        .call(
            "question.sync",
            json!({"projectId":project,"taskId":task,"groups":found.groups,"dismiss":closed}),
        )
        .await
        .map_err(|_| unavailable())?;
    let pending: HashSet<_> = page["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|group| group["id"].as_str())
        .collect();
    let resolved: Vec<_> = found
        .items
        .iter()
        .filter(|(id, _)| !pending.contains(id.as_str()))
        .map(|(_, item)| item.as_str())
        .collect();
    if !resolved.is_empty()
        && state
            .streams
            .resolve_questions(project, task, &resolved)
            .await
    {
        state.activity_changed();
    }
    Ok(page)
}

pub async fn list(State(state): State<App>, Path(path): Path<Params>) -> Reply {
    Ok(Json(sync(&state, &path, Value::Null).await?))
}

pub async fn change(State(state): State<App>, Path(path): Path<Params>, body: Input) -> Reply {
    let project = catalog::scope(&path).ok_or_else(missing)?;
    let task = &path["task"];
    let Json(body) = body.map_err(|_| invalid())?;
    if body.as_object().is_none_or(|obj| obj.len() != 1) {
        return Err(invalid());
    }
    let notify = || {
        let _ = state
            .events
            .send(json!({"type":"async-questions.changed","projectId":project,"taskId":task}));
    };
    let Some(id) = path.get("question") else {
        let ids = body["ids"]
            .as_array()
            .filter(|a| (1..=10000).contains(&a.len()))
            .ok_or_else(invalid)?;
        let mut seen = HashSet::new();
        for id in ids {
            let s = id
                .as_str()
                .filter(|s| (1..=128).contains(&s.encode_utf16().count()))
                .ok_or_else(invalid)?;
            if !seen.insert(s) {
                return Err(invalid());
            }
        }
        let page = sync(&state, &path, body["ids"].clone()).await?;
        notify();
        return Ok(Json(page));
    };
    let answers = body["answers"]
        .as_array()
        .filter(|v| (1..=100).contains(&v.len()))
        .ok_or_else(invalid)?;
    let mut trimmed = Vec::new();
    for a in answers {
        trimmed.push(
            a.as_str()
                .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 4000)
                .ok_or_else(invalid)?
                .trim(),
        );
    }
    let scope = tasks::scope(&state, project, task).await?;
    let key = json!({"projectId":project,"taskId":task,"id":id});
    let mut record = state
        .catalog
        .call("question.read", key.clone())
        .await
        .map_err(|_| unavailable())?;
    if record.is_null() {
        return Err(error(
            StatusCode::NOT_FOUND,
            "ASYNC_QUESTION_NOT_FOUND",
            "Question not found",
        ));
    }
    let fingerprint = encode_lower_hex(Sha256::digest(json!(trimmed).to_string()));
    if !record["fingerprint"].is_null() && record["fingerprint"] != fingerprint {
        return Err(resolved());
    }
    match record["group"]["status"].as_str() {
        Some("answered") if record["result"].is_object() => {
            let mut result = record["result"].take();
            result["questions"] = sync(&state, &path, Value::Null).await?;
            return Ok(Json(result));
        }
        Some("answering") => return Err(unknown()),
        Some("pending") => {}
        _ => return Err(resolved()),
    }
    let questions = record["group"]["questions"]
        .as_array()
        .filter(|v| v.len() == trimmed.len())
        .ok_or_else(invalid)?;
    let mut parts = Vec::new();
    for (question, answer) in questions.iter().zip(trimmed) {
        parts.push(format!(
            "{}\n{}",
            question["title"].as_str().ok_or_else(invalid)?,
            answer
        ));
    }
    let text = parts.join("\n\n");
    if text.encode_utf16().count() > 100000 {
        return Err(invalid());
    }
    let snapshot = host::call(&state, "task.read", json!({"taskId":task}), scope.clone()).await?;
    let running = snapshot["snapshot"]["turns"]
        .as_array()
        .ok_or_else(unavailable)?
        .iter()
        .rev()
        .find(|t| t["status"] == "running")
        .and_then(|t| t["id"].as_str());
    let input = json!({"type":"prompt","text":text,"skills":[],"attachments":[]});
    let prompt = attachments::prompt(&state, project, &input).await?;
    let mut update = key;
    record["fingerprint"] = json!(fingerprint);
    record["group"]["status"] = json!("answering");
    update["record"] = record;
    update["expected"] = json!("pending");
    if state
        .catalog
        .call("question.update", update.clone())
        .await
        .map_err(|_| unavailable())?
        != true
    {
        return Err(resolved());
    }
    notify();
    // 运行中的回合使用引导；结束后复用任务的 ACP 会话设置开启新回合。占用后的失败不能盲目重发。
    let mut params =
        json!({"taskId":task,"input":prompt,"idempotencyKey":format!("question-{id}")});
    let method = if let Some(turn) = running {
        params["turnId"] = json!(turn);
        "turn.steer"
    } else {
        "prompt.start"
    };
    update["expected"] = json!("answering");
    let turn = match host::call(&state, method, params, scope).await {
        Ok(turn) => turn,
        Err(response) if response.extensions().get::<host::NotSubmitted>().is_some() => {
            // 仅宿主确认未投递时释放占用和答案指纹，允许改答。超时或断线仍保留占用。
            update["record"]["group"]["status"] = json!("pending");
            update["record"]["fingerprint"].take();
            if state
                .catalog
                .call("question.update", update)
                .await
                .map_err(|_| unknown())?
                != true
            {
                return Err(unknown());
            }
            notify();
            return Err(response);
        }
        Err(_) => return Err(unknown()),
    };
    let (turn, turn_id) = if let Some(turn_id) = running {
        (Value::Null, json!(turn_id))
    } else {
        let turn_id = turn["id"].as_str().ok_or_else(unknown)?.to_owned();
        (turn, json!(turn_id))
    };
    update["record"]["group"]["status"] = json!("answered");
    let mut result = json!({"question":update["record"]["group"],"input":input,"turn":turn,"turnId":turn_id,"messageId":uuid::Uuid::new_v4().to_string(),"checkpoint":snapshot["checkpoint"]});
    update["record"]["result"] = result.clone();
    if state
        .catalog
        .call("question.update", update)
        .await
        .map_err(|_| unknown())?
        != true
    {
        return Err(unknown());
    }
    notify();
    result["questions"] = sync(&state, &path, Value::Null).await?;
    Ok(Json(result))
}
