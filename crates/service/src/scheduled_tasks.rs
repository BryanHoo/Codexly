use jiff::{
    Timestamp,
    tz::{Offset, TimeZone},
};
use rrule::{RRule, RRuleSet, Unvalidated};
use thiserror::Error;

use crate::scheduled_task::ScheduledTaskSchedule;

#[path = "scheduled_task_seek.rs"]
mod seek;

pub const EAST_EIGHT_OFFSET: Offset = Offset::constant(8);
const MIN_RECURRENCE_MILLIS: i64 = 60_000;

#[derive(Debug, Error)]
pub enum ScheduledTaskStoreError {
    #[error("invalid scheduled task schedule")]
    InvalidSchedule,
}

#[cfg(test)]
pub fn validate_and_resolve_next_run(
    schedule: &ScheduledTaskSchedule,
    after_unix_ms: i64,
) -> Result<i64, ScheduledTaskStoreError> {
    resolve_schedule_runs(schedule, after_unix_ms, 1)?
        .first()
        .copied()
        .ok_or(ScheduledTaskStoreError::InvalidSchedule)
}

/// 两个入口都要先按公开协议拒绝越界时间和未知字段，再交给同一个有界预览计算。
pub async fn preview(
    schedule: serde_json::Value,
) -> Result<serde_json::Value, ScheduledTaskStoreError> {
    if !crate::local_catalog::valid_plan_schedule(&schedule) {
        return Err(ScheduledTaskStoreError::InvalidSchedule);
    }
    let schedule =
        serde_json::from_value(schedule).map_err(|_| ScheduledTaskStoreError::InvalidSchedule)?;
    let dates = tokio::task::spawn_blocking(move || {
        resolve_schedule_runs(&schedule, Timestamp::now().as_millisecond(), 5)
    })
    .await
    .map_err(|_| ScheduledTaskStoreError::InvalidSchedule)??;
    Ok(serde_json::json!({"dates":dates}))
}

/// 预览和调度共用同一解析入口；空结果表示计划已结束，畸形规则仍返回错误。
pub fn resolve_schedule_runs(
    schedule: &ScheduledTaskSchedule,
    after_unix_ms: i64,
    limit: u16,
) -> Result<Vec<i64>, ScheduledTaskStoreError> {
    if !(1..=5).contains(&limit) {
        return Err(ScheduledTaskStoreError::InvalidSchedule);
    }
    match schedule {
        ScheduledTaskSchedule::Once { at_unix_ms } => (*at_unix_ms > after_unix_ms)
            .then_some(vec![*at_unix_ms])
            .ok_or(ScheduledTaskStoreError::InvalidSchedule),
        ScheduledTaskSchedule::Rrule {
            rrule,
            start_at_unix_ms,
        } => {
            let set = parse_rrule(*start_at_unix_ms, rrule)?;
            if set.get_rrule().iter().any(|rule| {
                rule.get_count().is_some_and(|count| count > 10_000)
                    || (rule.get_freq() == rrule::Frequency::Secondly && rule.get_interval() < 60)
                    || rule.get_by_second().len() > 1
            }) {
                return Err(ScheduledTaskStoreError::InvalidSchedule);
            }
            let first_dates = set.clone().all(2).dates;
            if first_dates.is_empty() {
                return Err(ScheduledTaskStoreError::InvalidSchedule);
            }
            if first_dates.len() > 1
                && first_dates[1].timestamp().as_millisecond()
                    - first_dates[0].timestamp().as_millisecond()
                    < MIN_RECURRENCE_MILLIS
            {
                return Err(ScheduledTaskStoreError::InvalidSchedule);
            }
            let threshold = timestamp(after_unix_ms.saturating_add(1))?;
            let result = seek::seek_recurrence(set, threshold)
                .after(threshold.to_zoned(TimeZone::UTC))
                .all(limit);
            // 引擎触发保护上限不能伪装成已结束；返回数量也始终受调用方上限约束。
            if result.limited && result.dates.len() < usize::from(limit) {
                return Err(ScheduledTaskStoreError::InvalidSchedule);
            }
            Ok(result
                .dates
                .iter()
                .map(|date| date.timestamp().as_millisecond())
                .collect())
        }
    }
}

fn parse_rrule(start_at_unix_ms: i64, rrule: &str) -> Result<RRuleSet, ScheduledTaskStoreError> {
    // RRULE 仍按秒保存起点。以固定 UTC+8 的墙钟日历展开，UNTIL 继续使用绝对时间。
    let anchor = timestamp(start_at_unix_ms)?;
    let start = timestamp(anchor.as_millisecond().div_euclid(1000) * 1000)?
        .to_zoned(EAST_EIGHT_OFFSET.to_time_zone());
    let normalized = rrule.trim().strip_prefix("RRULE:").unwrap_or(rrule.trim());
    if normalized.is_empty()
        || normalized.len() > 2_048
        || normalized.contains('\r')
        || normalized.contains('\n')
    {
        return Err(ScheduledTaskStoreError::InvalidSchedule);
    }
    let rule = normalized
        .parse::<RRule<Unvalidated>>()
        .and_then(|rule| rule.validate(start.clone()))
        .map_err(|_| ScheduledTaskStoreError::InvalidSchedule)?;
    Ok(RRuleSet::new(start).rrule(rule))
}

fn timestamp(value: i64) -> Result<Timestamp, ScheduledTaskStoreError> {
    Timestamp::from_millisecond(value).map_err(|_| ScheduledTaskStoreError::InvalidSchedule)
}
