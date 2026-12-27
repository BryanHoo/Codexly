use super::{acp_plan_service::AcpPlanService, error::AppError};
use serde_json::{Value, json};
use std::future::Future;
use tokio_util::sync::CancellationToken;

#[derive(serde::Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    List {
        #[serde(default, deserialize_with = "present")]
        after: Option<String>,
        #[serde(default, deserialize_with = "present")]
        limit: Option<u32>,
    },
    Read {
        plan_id: String,
    },
    History {
        plan_id: String,
    },
    Run {
        plan_id: String,
        expected_revision: u64,
        expected_state_revision: u64,
        run_id: String,
    },
    Save {
        plan_id: String,
        input: Value,
    },
    Delete {
        plan_id: String,
        expected_revision: u64,
    },
    Stage {
        plan_id: String,
        project_id: String,
        attachment: Value,
    },
}
// 可省略分页字段，但显式 null 不能冒充缺省；与共享 TypeBox 请求契约一致。
fn present<'de, T: serde::Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}
/// 交付层仅固定 desktop 来源；不开放任意 catalog 操作，也不把目录覆盖传给 ACP。
pub(super) async fn deliver<F, Fut>(
    service: &AcpPlanService,
    request: Value,
    preview: F,
    cancel: &CancellationToken,
) -> Result<Value, AppError>
where
    F: FnOnce(String, String, Value) -> Fut,
    Fut: Future<Output = Result<Value, AppError>>,
{
    if cancel.is_cancelled() {
        return Err(AppError::RequestCancelled);
    }
    let request: Request =
        serde_json::from_value(request).map_err(|_| AppError::ScheduledTaskInvalid)?;
    match request {
        Request::List { after, limit } => Ok(service.list(after, limit).await?),
        Request::Read { plan_id } => Ok(service.require(&plan_id).await?),
        Request::History { plan_id } => Ok(service.history(&plan_id).await?),
        Request::Run {
            plan_id,
            expected_revision,
            expected_state_revision,
            run_id,
        } => service
            .run_now(
                &plan_id,
                expected_revision,
                expected_state_revision,
                &run_id,
                cancel,
            )
            .await
            .map_err(AppError::from),
        Request::Save { plan_id, input } => service
            .save(
                &plan_id,
                input,
                |project, engine, values| async move {
                    preview(project, engine, values)
                        .await
                        .map_err(|err| match err {
                            AppError::RequestCancelled => {
                                codexly_service::acp_plan_service::PlanError::RequestCancelled
                            }
                            _ => codexly_service::acp_plan_service::PlanError::PreviewUnavailable,
                        })
                },
                || jiff::Timestamp::now().as_millisecond(),
                cancel,
            )
            .await
            .map_err(AppError::from),
        Request::Delete {
            plan_id,
            expected_revision,
        } => {
            if !service.delete(&plan_id, expected_revision).await? {
                return Err(AppError::ScheduledTaskConfigConflict);
            }
            Ok(json!({"deleted":true}))
        }
        Request::Stage {
            plan_id,
            project_id,
            attachment,
        } => service
            .stage(&plan_id, &project_id, &attachment, cancel)
            .await
            .map_err(AppError::from),
    }
}
#[cfg(test)]
#[path = "acp_plan_delivery_tests.rs"]
mod tests;
