use super::*;
use axum::extract::{Extension, Query};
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
/// 在查回执和调度前由后台读取。新建计划沿用当前授权，已有临时计划只复用保存时的授权。
#[derive(Clone)]
pub struct Plan {
    id: String,
    state: App,
    project: Option<String>,
}

impl Plan {
    pub async fn resolve(state: &App, id: String) -> Result<Self, Response> {
        let row = state
            .catalog
            .call("acp.plan.scope", json!({"source":SOURCE,"scheduleId":id}))
            .await
            .map_err(failure)?;
        let project = row["projectId"].as_str();
        let state = match project {
            Some("temporary") => {
                let bound = row["root"].as_str().map(PathBuf::from);
                if !state.config.workspace_roots.is_empty() {
                    let path = match &bound {
                        Some(root) => root.clone(),
                        None => codexly_service::temporary_workspace_settings::read_root(
                            &state.config.application_directory,
                        )
                        .await
                        .map_err(|_| invalid())?,
                    };
                    if !visibility::root(state, path.to_str().ok_or_else(invalid)?).await {
                        return Err(workspace::outside_workspace());
                    }
                }
                state.plan_scope(bound)
            }
            Some(project) => {
                visibility::project(state, project).await?;
                state.clone()
            }
            None => state.clone(),
        };
        Ok(Self {
            id,
            state,
            project: project.map(str::to_owned),
        })
    }
    async fn check(&self, id: &str) -> Result<(), Response> {
        if let Some(project) = &self.project {
            if project != id {
                return Err(problem(PlanError::ScheduledTaskConfigConflict));
            }
            return Ok(());
        }
        visibility::project(&self.state, id).await
    }
}

pub async fn list(
    State(state): State<App>,
    params: Result<Query<Page>, axum::extract::rejection::QueryRejection>,
) -> Reply {
    let Query(params) = params.map_err(|_| invalid())?;
    // HTTP 查询参数保留十进制原文检查，分页范围、来源和查询语义由服务统一处理。
    let limit = if let Some(raw) = params.limit {
        let n = raw.parse::<u32>().map_err(|_| invalid())?;
        if raw != n.to_string() {
            return Err(invalid());
        }
        Some(n)
    } else {
        None
    };
    let mut page = service(&state)
        .list(params.after, limit)
        .await
        .map_err(problem)?;
    if !state.config.workspace_roots.is_empty() {
        let rows = page["data"].as_array_mut().ok_or_else(invalid)?;
        let mut visible = Vec::new();
        for row in rows.drain(..) {
            let project = row["projectId"].as_str().ok_or_else(invalid)?;
            let grant = if project == "temporary" {
                let id = row["scheduleId"].as_str().ok_or_else(invalid)?;
                Plan::resolve(&state, id.to_owned()).await.is_ok()
            } else {
                visibility::project(&state, project).await.is_ok()
            };
            if grant {
                visible.push(row);
            }
        }
        *rows = visible;
    }
    Ok(Json(page))
}

pub async fn read(Extension(Plan { state, id, .. }): Extension<Plan>) -> Reply {
    service(&state)
        .require(&id)
        .await
        .map(Json)
        .map_err(problem)
}

pub async fn history(Extension(Plan { state, id, .. }): Extension<Plan>) -> Reply {
    service(&state)
        .history(&id)
        .await
        .map(Json)
        .map_err(problem)
}

pub async fn delete(Extension(Plan { state, id, .. }): Extension<Plan>, body: Input) -> Reply {
    let Json(body) = body.map_err(|_| invalid())?;
    let revision = body["expectedRevision"].as_u64().ok_or_else(invalid)?;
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
    acp_plan_service::{self, AcpPlanService, PlanError, SOURCE},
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
    AcpPlanService::new(
        &state.config.application_directory,
        (!state.config.workspace_roots.is_empty()).then_some(state.temporary_cwd.as_path()),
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
    codexly_service::scheduled_tasks::preview(input["schedule"].take())
        .await
        .map(Json)
        .map_err(|_| invalid())
}

pub async fn save(Extension(plan): Extension<Plan>, body: Input) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    plan.check(
        input["definition"]["projectId"]
            .as_str()
            .ok_or_else(invalid)?,
    )
    .await?;
    let Plan { state, id, .. } = plan;
    let cancel = CancellationToken::new();
    let _guard = cancel.clone().drop_guard();
    service(&state)
        .save(
            &id,
            input,
            |project, engine, values| async move {
                let scope = tasks::workspace_scope(&state, &project, None)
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
    Extension(Plan { state, id, .. }): Extension<Plan>,
    body: Result<Json<Run>, JsonRejection>,
) -> Reply {
    let Json(run) = body.map_err(|_| invalid())?;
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
    Extension(plan): Extension<Plan>,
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
    plan.check(&stage.project_id).await?;
    let Plan { state, id, .. } = plan;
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
        |id, run| async { execute(&state, id, run).await },
        &state.plan_wake,
        &stop,
        now,
        |err| eprintln!("ACP plan scheduler: {err}"),
    )
    .await
}

async fn execute(state: &App, id: String, run_id: String) -> Result<Value, PlanError> {
    let store = &state.catalog;
    let (run, owned) = acp_plan_service::acquire(store, &id, &run_id).await?;
    if run["status"] != "unknown" {
        return Ok(run);
    }
    // unknown 只核对账本，不因每分钟的恢复扫描延长后台寿命。已领取的投递必须等到回执落盘。
    let _delivery = if owned {
        changed(state);
        Some(state.activity.enter().ok_or(PlanError::RequestCancelled)?)
    } else {
        None
    };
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
        let submitting = owned
            && phase["status"] == "available"
            && store.call("task.read", json!({"id":task})).await?.is_null();
        if submitting {
            let plan = json!({"source":"web","scheduleId":id,"revision":run["definitionRevision"],"definition":definition});
            let restored = acp_plan_resources::restore(
                directory,
                store,
                &plan,
                &task,
                &CancellationToken::new(),
            )
            .await;
            if let Ok(prompt) = restored
                && let Ok(scope) = Plan::resolve(state, id.clone()).await
                && scope.project.as_deref() == Some(project)
            {
                let _result = submissions::start(
                    &scope.state,
                    project,
                    &key,
                    input,
                    submissions::Source::Plan(prompt),
                )
                .await;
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
        } else {
            let created = !store.call("task.read", json!({"id":task})).await?.is_null();
            intent["taskId"] = json!(created.then_some(&task));
            if submitting && phase["status"] == "available" {
                // 只接受宿主明确的未提交结果，保留已经创建的任务以供检查。
                intent["status"] = json!("failed");
                intent["error"] = json!("Could not submit ACP plan");
            } else if created && run["taskId"].is_null() {
                intent["status"] = json!("unknown");
                intent["error"] = run["error"].clone();
                intent["expectedStatus"] = json!("unknown");
                let updated = store.call("acp.plan.finish", intent).await?;
                changed(state);
                return Ok(updated);
            } else {
                return Ok(run);
            }
        }
        intent = store.call("acp.plan.completion.put", intent).await?;
        if intent.is_null() {
            return Ok(run);
        }
    }
    // 完成意图先于清理落盘。重启后能继续清理，不能二次投递。
    acp_plan_resources::discard_task(directory, intent["taskId"].as_str().unwrap_or(&task)).await?;
    intent["expectedStatus"] = json!("unknown");
    let result = store.call("acp.plan.finish", intent).await?;
    if !result.is_null() {
        changed(state)
    }
    Ok(result)
}
