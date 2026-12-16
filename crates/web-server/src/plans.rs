use super::*;
use axum::extract::{Path, Query};
use codexly_service::local_catalog::CatalogError;

type Reply = Result<Json<Value>, Response>;

fn failure(err: CatalogError) -> Response {
    match err {
        CatalogError::InvalidMessage => invalid(),
        _ => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROVIDER_ERROR",
            "Plan catalog unavailable",
        ),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Page {
    limit: Option<String>,
    after: Option<String>,
}
pub async fn list(
    State(state): State<App>,
    params: Result<Query<Page>, axum::extract::rejection::QueryRejection>,
) -> Reply {
    let Query(params) = params.map_err(|_| invalid())?;
    let raw = params.limit.as_deref().unwrap_or("20");
    let limit = raw.parse::<u32>().map_err(|_| invalid())?;
    if !(1..=100).contains(&limit)
        || raw != limit.to_string()
        || params
            .after
            .as_ref()
            .is_some_and(|a| a.encode_utf16().count() > 256)
    {
        return Err(invalid());
    }
    // 旧数据库按来源保存两类计划。来源只能由入口选择，避免跨端误操作。
    let mut input = json!({"source":"web","limit":limit});
    if let Some(after) = params.after {
        input["after"] = json!(after);
    }
    Ok(Json(
        state
            .catalog
            .call("acp.plan.list", input)
            .await
            .map_err(failure)?,
    ))
}

pub async fn read(State(state): State<App>, Path(id): Path<String>) -> Reply {
    query(&state, &id, "acp.plan.view").await
}

pub async fn history(State(state): State<App>, Path(id): Path<String>) -> Reply {
    // 项目移除后仍允许查看历史，只查询有界元数据，不加载附件或启动宿主。
    query(&state, &id, "acp.plan.history").await
}

async fn query(state: &Server, id: &str, op: &str) -> Reply {
    if id.is_empty() || id.encode_utf16().count() > 256 {
        return Err(invalid());
    }
    let result = state
        .catalog
        .call(op, json!({"source":"web","scheduleId":id}))
        .await
        .map_err(failure)?;
    if result.is_null() {
        return Err(error(
            StatusCode::NOT_FOUND,
            "TASK_NOT_FOUND",
            "ACP plan not found",
        ));
    }
    Ok(Json(result))
}

pub async fn delete(State(state): State<App>, Path(id): Path<String>, body: Input) -> Reply {
    let Json(body) = body.map_err(|_| invalid())?;
    let revision = body["expectedRevision"]
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or_else(invalid)?;
    if body.as_object().is_none_or(|v| v.len() != 1) {
        return Err(invalid());
    }
    if !service(&state)
        .delete(&id, revision)
        .await
        .map_err(problem)?
    {
        return Err(problem(PlanError::ScheduledTaskConfigConflict));
    }
    Ok(Json(json!({"deleted":true})))
}

use codexly_service::{
    acp_plan_resources, acp_plan_scheduler,
    acp_plan_service::{self, AcpPlanService, PlanError, Source},
    encoding::encode_lower_hex,
};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

fn problem(err: PlanError) -> Response {
    match err {
        PlanError::ScheduledTaskInvalid | PlanError::Workspace(_) => invalid(),
        PlanError::LocalCatalog(err) => failure(err),
        PlanError::ScheduledTaskNotFound => error(
            StatusCode::NOT_FOUND,
            "TASK_NOT_FOUND",
            "ACP plan not found",
        ),
        PlanError::ScheduledTaskConfigConflict => error(
            StatusCode::CONFLICT,
            "IDEMPOTENCY_CONFLICT",
            "ACP plan changed or has an unresolved launch",
        ),
        PlanError::ScheduledTaskBusy => error(
            StatusCode::CONFLICT,
            "INVALID_REQUEST",
            "ACP plan is starting",
        ),
        _ => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROVIDER_ERROR",
            "Plan workspace or provider unavailable",
        ),
    }
}
fn changed(state: &Server) {
    let _ = state.events.send(json!({"type":"acp-plans.changed"}));
}
fn service(state: &App) -> AcpPlanService {
    let notify = state.clone();
    AcpPlanService::web(
        &state.config.application_directory,
        &state.config.standalone_cwd,
        state.catalog.clone(),
        move || {
            notify.plan_wake.notify_one();
            changed(&notify);
        },
    )
}

fn now() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

pub async fn preview(body: Input) -> Reply {
    let Json(mut input) = body.map_err(|_| invalid())?;
    if input.as_object().is_none_or(|o| o.len() != 1) {
        return Err(invalid());
    }
    let schedule = input["schedule"].take();
    if !codexly_service::local_catalog::valid_plan_schedule(&schedule) {
        return Err(invalid());
    }
    let schedule = serde_json::from_value(schedule).map_err(|_| invalid())?;
    let dates = tokio::task::spawn_blocking(move || {
        codexly_service::scheduled_tasks::resolve_schedule_runs(&schedule, now(), 5)
    })
    .await
    .map_err(|_| invalid())?
    .map_err(|_| invalid())?;
    Ok(Json(json!({"dates":dates})))
}

pub async fn save(State(state): State<App>, Path(id): Path<String>, body: Input) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    let cancel = CancellationToken::new();
    let _guard = cancel.clone().drop_guard();
    service(&state)
        .save(
            &id,
            input,
            |project, engine, values| async move {
                let scope = submissions::project(&state, &project)
                    .await
                    .map_err(|_| PlanError::FilesystemRequestFailed)?;
                host::call(
                    &state,
                    "settings.preview",
                    json!({"engine":engine,"values":values}),
                    scope,
                )
                .await
                .map_err(|_| PlanError::PreviewUnavailable)
            },
            now,
            &cancel,
        )
        .await
        .map(Json)
        .map_err(problem)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Run {
    expected_revision: u64,
    expected_state_revision: u64,
    run_id: String,
}
pub async fn run_now(
    State(state): State<App>,
    Path(id): Path<String>,
    body: Result<Json<Run>, JsonRejection>,
) -> Reply {
    let Json(run) = body.map_err(|_| invalid())?;
    if [run.expected_revision, run.expected_state_revision]
        .iter()
        .any(|n| !(1..=9_007_199_254_740_991).contains(n))
        || run.run_id.is_empty()
        || run.run_id.encode_utf16().count() > 256
    {
        return Err(invalid());
    }
    service(&state)
        .run_now(
            &id,
            run.expected_revision,
            run.expected_state_revision,
            &run.run_id,
            &CancellationToken::new(),
        )
        .await
        .map(Json)
        .map_err(problem)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Stage {
    project_id: String,
    upload_id: String,
}
pub async fn stage(
    State(state): State<App>,
    Path(id): Path<String>,
    body: Result<Json<Stage>, JsonRejection>,
) -> Reply {
    let Json(stage) = body.map_err(|_| invalid())?;
    if stage.project_id.is_empty()
        || stage.project_id.encode_utf16().count() > 128
        || stage.upload_id.is_empty()
        || stage.upload_id.encode_utf16().count() > 256
    {
        return Err(invalid());
    }
    let (item, _, _) = attachments::lookup(&state, &stage.project_id, &stage.upload_id).await?;
    let cancel = CancellationToken::new();
    let _guard = cancel.clone().drop_guard();
    service(&state)
        .stage(&id, &stage.project_id, &item, &cancel)
        .await
        .map(Json)
        .map_err(problem)
}

pub async fn schedule(state: App, stop: CancellationToken) -> Result<(), PlanError> {
    acp_plan_scheduler::run(
        &state.catalog,
        Source::Web,
        |id, run| async { execute(&state, id, run).await },
        &state.plan_wake,
        &stop,
        now,
        |err| eprintln!("ACP plan scheduler: {err}"),
    )
    .await
}

async fn execute(state: &Server, id: String, run_id: String) -> Result<Value, PlanError> {
    let store = &state.catalog;
    let (run, owned) = acp_plan_service::acquire(store, Source::Web, &id, &run_id).await?;
    if run["status"] != "unknown" {
        return Ok(run);
    }
    if owned {
        changed(state)
    }
    let definition = &run["definition"];
    let project = definition["projectId"]
        .as_str()
        .ok_or(PlanError::ScheduledTaskInvalid)?;
    let key = format!(
        "acp-plan:web:{}",
        encode_lower_hex(Sha256::digest(json!([id, run_id]).to_string()))
    );
    let task = submissions::task_id(project, &key);
    let input = json!({"type":"acp-prompt","engine":definition["engine"],"initialConfig":definition["values"],"input":definition["prompt"]});
    let identity = submissions::identity(project, &task, &key, &input);
    let directory = &state.config.application_directory;
    let lookup = json!({"source":"web","scheduleId":id,"runId":run_id,"projectId":project});
    let mut intent = store
        .call("acp.plan.completion.read", lookup.clone())
        .await?;
    if intent.is_null() {
        let mut phase = store.call("acp.submission.read", identity.clone()).await?;
        // 恢复只核对持久回执。已有任务或未决提交都不能再次启动外部 Agent。
        if owned
            && phase["status"] == "available"
            && store.call("task.read", json!({"id":task})).await?.is_null()
        {
            let plan = json!({"source":"web","scheduleId":id,"revision":run["definitionRevision"],"definition":definition});
            let restored = acp_plan_resources::restore(
                directory,
                store,
                &plan,
                &task,
                &CancellationToken::new(),
            )
            .await;
            if let Ok(prompt) = restored {
                let _result =
                    submissions::start(state, project, &key, input, Some(prompt.input)).await;
            }
            phase = store.call("acp.submission.read", identity).await?;
        }
        intent = lookup;
        if phase["status"] == "completed"
            && phase["result"]["id"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
        {
            intent["status"] = json!("started");
            intent["taskId"] = json!(task);
            intent["error"] = Value::Null;
        } else if owned
            && phase["status"] == "available"
            && store.call("task.read", json!({"id":task})).await?.is_null()
        {
            intent["status"] = json!("failed");
            intent["taskId"] = Value::Null;
            intent["error"] = json!("Could not prepare ACP plan");
        } else {
            return Ok(run);
        }
        intent = store.call("acp.plan.completion.put", intent).await?;
        if intent.is_null() {
            return Ok(run);
        }
    }
    // 完成意图先于清理落盘。重启后能继续清理，不能二次投递。
    acp_plan_resources::discard_task(directory, &task).await?;
    intent["expectedStatus"] = json!("unknown");
    let result = store.call("acp.plan.finish", intent).await?;
    if !result.is_null() {
        changed(state)
    }
    Ok(result)
}
