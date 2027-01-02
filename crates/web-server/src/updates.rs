use super::*;
use axum::extract::Query;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};

type Cache = Arc<Mutex<Option<(Instant, Value)>>>;

#[derive(Default)]
pub struct Updates {
    last: Cache,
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
    // 桌面随包网页跟随原生安装包更新。与命令行共用后台时也不能读写 npm 更新缓存。
    if state.config.desktop_web {
        let version = update_registry::app_version().map_err(|_| invalid())?;
        return Ok(Json(
            json!({"appVersion":version.to_string(),"status":"current",
            "latestVersion":null,"releaseNotes":null,"updateAvailable":false}),
        ));
    }
    read(
        state.updates.last.clone(),
        query.refresh.unwrap_or(false),
        update_registry::Sources::default(),
    )
    .await
}

pub(super) async fn read(
    last: Cache,
    refresh: bool,
    sources: update_registry::Sources,
) -> Result<Json<Value>, Response> {
    let started = Instant::now();
    let failure = || {
        error(
            StatusCode::BAD_GATEWAY,
            "UPDATE_CHECK_FAILED",
            "Package check failed",
        )
    };
    // 检查任务独立于 HTTP 生命周期。并发强制刷新只复用本次请求开始后取得的结果。
    tokio::spawn(async move {
        let mut cache = last.lock().await;
        if let Some((at, value)) = &mut *cache {
            if value["status"] == "restart-required" || *at >= started {
                return Ok(Json(value.clone()));
            }
            if !refresh
                && value["status"] != "check-failed"
                && at.elapsed() < Duration::from_secs(300)
            {
                if value["status"] == "available"
                    && value["releaseNotes"].is_null()
                    && let Some(version) = value["latestVersion"]
                        .as_str()
                        .and_then(update_registry::parse)
                    && let Some(client) = update_registry::client()
                {
                    value["releaseNotes"] = json!(
                        update_registry::remote_notes(&client, &sources.changelog, &version).await
                    );
                }
                return Ok(Json(value.clone()));
            }
        }
        let current = update_registry::app_version().map_err(|_| failure())?;
        let result = update_registry::check(
            &current,
            &sources,
            cache.as_ref().map(|(_, value)| value),
            false,
        )
        .await;
        // 离线时也向本轮等待者分发同一个结果。下一次独立检查仍可立即重试。
        *cache = Some((Instant::now(), result.clone()));
        Ok(Json(result))
    })
    .await
    .map_err(|_| failure())?
}

pub async fn progress(State(state): State<App>) -> Json<Value> {
    if state.config.desktop_web {
        return Json(json!({"progress":null}));
    }
    Json(json!({"progress":*state.updates.progress.lock().await}))
}
pub async fn install(State(state): State<App>, body: Input) -> Result<Json<Value>, Response> {
    let Json(input) = body.map_err(|_| invalid())?;
    let version = input["version"]
        .as_str()
        .filter(|v| update_registry::parse(v).is_some())
        .ok_or_else(invalid)?;
    if input != json!({"version":version}) {
        return Err(invalid());
    }
    let result = install_once(&state.updates, version, invoke(&state, version)).await?;
    if result["status"] == "restart-required" {
        state.activity.prepare_update().await;
    }
    Ok(result)
}

// mutations::run 已将写入交给独立任务，浏览器断开后仍会持锁并保存回执。
async fn install_once(
    updates: &Updates,
    version: &str,
    worker: impl Future<Output = Result<Value, Response>>,
) -> Result<Json<Value>, Response> {
    let _guard = updates.install.try_lock().map_err(|_| {
        error(
            StatusCode::CONFLICT,
            "UPDATE_NOT_AVAILABLE",
            "Installation in progress",
        )
    })?;
    let mut cache = updates.last.lock().await;
    if let Some((_, value)) = &*cache
        && value["status"] == "restart-required"
    {
        if value["latestVersion"] == version {
            return Ok(Json(value.clone()));
        }
        return Err(error(
            StatusCode::CONFLICT,
            "UPDATE_NOT_AVAILABLE",
            "Restart required",
        ));
    }
    *updates.progress.lock().await = json!({"phase":"checking","percent":0});
    match worker.await {
        Ok(value) => {
            *cache = Some((Instant::now(), value.clone()));
            Ok(Json(value))
        }
        Err(err) => {
            *updates.progress.lock().await = Value::Null;
            Err(err)
        }
    }
}

async fn invoke(state: &Server, version: &str) -> Result<Value, Response> {
    let install_failure = || {
        error(
            StatusCode::BAD_GATEWAY,
            "UPDATE_INSTALL_FAILED",
            "Package command failed",
        )
    };
    let (_dir, mut child) =
        package_update::launch(&state.executable, &state.config.node, version, false)
            .await
            .map_err(|_| install_failure())?;
    let mut lines = BufReader::new(child.stdout.take().ok_or_else(install_failure)?).lines();
    let mut outcome = None;
    while let Some(line) = lines.next_line().await.map_err(|_| install_failure())? {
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
        return Err(install_failure());
    }
    let mut outcome = outcome.ok_or_else(install_failure)?;
    match outcome["error"].as_str() {
        Some("INVALID_REQUEST") => Err(invalid()),
        Some("UPDATE_NOT_AVAILABLE") => Err(error(
            StatusCode::CONFLICT,
            "UPDATE_NOT_AVAILABLE",
            "The requested update is not available",
        )),
        Some(package_update::ROLLBACK_FAILED) => Err(error(
            StatusCode::BAD_GATEWAY,
            package_update::ROLLBACK_FAILED,
            "Rollback failed. Check the server logs for the backup location.",
        )),
        Some(code @ ("UPDATE_INSTALL_FAILED" | "UPDATE_CHECK_FAILED")) => Err((
            StatusCode::BAD_GATEWAY,
            Json(json!({"code":code,"message":"Package update failed","retryable":true})),
        )
            .into_response()),
        _ if outcome["result"].is_object() => Ok(outcome["result"].take()),
        _ => Err(install_failure()),
    }
}

#[cfg(test)]
#[tokio::test]
async fn detached_install_keeps_lock_then_reuses_restart_result() {
    let updates = Arc::new(Updates::default());
    let state = updates.clone();
    let (started, wait) = tokio::sync::oneshot::channel();
    let (resume, hold) = tokio::sync::oneshot::channel();
    // 丢弃请求方持有的任务句柄，模拟写入交给独立任务后连接断开。
    drop(tokio::spawn(async move {
        install_once(&state, "1.2.3", async {
            started.send(()).unwrap();
            hold.await.unwrap();
            Ok(json!({"latestVersion":"1.2.3","status":"restart-required"}))
        })
        .await
    }));
    wait.await.unwrap();
    let retry = || install_once(&updates, "1.2.3", async { panic!("不能重复安装") });
    assert_eq!(retry().await.unwrap_err().status(), StatusCode::CONFLICT);
    resume.send(()).unwrap();
    let info = read(
        updates.last.clone(),
        true,
        update_registry::Sources::default(),
    )
    .await
    .unwrap();
    assert_eq!(info["status"], "restart-required");
    assert_eq!(retry().await.unwrap().0, info.0);
}
