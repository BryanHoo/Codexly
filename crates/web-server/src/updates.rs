use super::*;
use axum::extract::Query;
use std::{
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::io::{AsyncBufReadExt, BufReader};

#[derive(Default)]
pub struct Updates {
    last: Arc<Mutex<Option<(Instant, Value)>>>,
    progress: Mutex<Value>,
    install: Mutex<()>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    refresh: Option<bool>,
}

pub async fn info(
    State(state): State<App>,
    query: Result<Query<Check>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, Response> {
    let Query(query) = query.map_err(|_| invalid())?;
    let mut cache = state.updates.last.clone().lock_owned().await;
    if let Some((at, value)) = &*cache
        && (value["status"] == "restart-required"
            || (!query.refresh.unwrap_or(false) && at.elapsed() < Duration::from_secs(300)))
    {
        return Ok(Json(value.clone()));
    }
    // 获得检查资格后再启动独立任务。浏览器取消请求时仍读完子进程管道并回收进程，
    // 后续请求等待同一把锁并复用成功结果，安装也不会被较早的检查覆盖。
    tokio::spawn(async move {
        let result = invoke(&state, None).await?;
        if result["status"] != "check-failed" {
            *cache = Some((Instant::now(), result.clone()))
        }
        Ok(Json(result))
    })
    .await
    .map_err(|_| {
        error(
            StatusCode::BAD_GATEWAY,
            "UPDATE_CHECK_FAILED",
            "Package command failed",
        )
    })?
}
pub async fn progress(State(state): State<App>) -> Json<Value> {
    Json(json!({"progress":*state.updates.progress.lock().await}))
}
pub async fn install(State(state): State<App>, body: Input) -> Result<Json<Value>, Response> {
    let Json(input) = body.map_err(|_| invalid())?;
    let version = input["version"]
        .as_str()
        .filter(|v| {
            !v.is_empty()
                && v.len() <= 256
                && v.as_bytes()[0].is_ascii_digit()
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
        })
        .ok_or_else(invalid)?;
    if input != json!({"version":version}) {
        return Err(invalid());
    }
    let _guard = state.updates.install.try_lock().map_err(|_| {
        error(
            StatusCode::CONFLICT,
            "UPDATE_NOT_AVAILABLE",
            "Installation in progress",
        )
    })?;
    let mut cache = state.updates.last.lock().await;
    if let Some((_, value)) = &*cache
        && value["status"] == "restart-required"
        && value["latestVersion"] == version
    {
        return Ok(Json(value.clone()));
    }
    *state.updates.progress.lock().await = json!({"phase":"checking","percent":0});
    match invoke(&state, Some(version)).await {
        Ok(value) => {
            *cache = Some((Instant::now(), value.clone()));
            Ok(Json(value))
        }
        Err(err) => {
            *state.updates.progress.lock().await = Value::Null;
            Err(err)
        }
    }
}

async fn invoke(state: &Server, version: Option<&str>) -> Result<Value, Response> {
    let failure = || {
        error(
            StatusCode::BAD_GATEWAY,
            if version.is_some() {
                "UPDATE_INSTALL_FAILED"
            } else {
                "UPDATE_CHECK_FAILED"
            },
            "Package command failed",
        )
    };
    // 只启动随包发布的 CLI 命令，不拼接 shell。安装过程由 CLI 完成版本核验、备份和回滚。
    let mut command = tokio::process::Command::new(&state.config.node);
    command
        .arg(&state.config.package_update)
        .args(version)
        .stdin(Stdio::null())
        .stdout(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn().map_err(|_| failure())?;
    let mut lines = BufReader::new(child.stdout.take().ok_or_else(failure)?).lines();
    let mut outcome = None;
    while let Some(line) = lines.next_line().await.map_err(|_| failure())? {
        let Ok(mut msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(progress) = msg.get_mut("progress") {
            *state.updates.progress.lock().await = progress.take();
        } else {
            outcome = Some(msg)
        }
    }
    if !child.wait().await.is_ok_and(|s| s.success()) {
        return Err(failure());
    }
    let mut outcome = outcome.ok_or_else(failure)?;
    match outcome["error"].as_str() {
        Some("INVALID_REQUEST") => Err(invalid()),
        Some("UPDATE_NOT_AVAILABLE") => Err(error(
            StatusCode::CONFLICT,
            "UPDATE_NOT_AVAILABLE",
            "The requested update is not available",
        )),
        Some(code @ ("UPDATE_INSTALL_FAILED" | "UPDATE_CHECK_FAILED")) => Err((
            StatusCode::BAD_GATEWAY,
            Json(json!({"code":code,"message":"Package update failed","retryable":true})),
        )
            .into_response()),
        _ if outcome["result"].is_object() => Ok(outcome["result"].take()),
        _ => Err(failure()),
    }
}
