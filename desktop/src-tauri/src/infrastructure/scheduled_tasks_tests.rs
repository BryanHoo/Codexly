use std::sync::atomic::{AtomicU64, Ordering};

use jiff::{Timestamp, tz::TimeZone};

use serde_json::json;

use super::scheduled_tasks::{
    MAX_SCHEDULED_TASK_RUNS, read_scheduled_tasks, resolve_schedule_runs,
    validate_and_resolve_next_run, write_scheduled_tasks,
};
use crate::domain::{
    conversation::{AgentPromptInput, AgentTurnOptions},
    scheduled_task::{
        ScheduledTask, ScheduledTaskRun, ScheduledTaskRunStatus, ScheduledTaskSchedule,
    },
};

static TEST_ID: AtomicU64 = AtomicU64::new(1);

#[test]
#[ignore = "run with --release --ignored --nocapture to measure recurrence seeking"]
fn scheduled_preview_performance() {
    use std::time::Instant;
    let source = "DTSTART:19700101T013000Z\nRRULE:FREQ=HOURLY;INTERVAL=4";
    let set: rrule::RRuleSet = source.parse().unwrap();
    let start = set.get_dt_start().timestamp().as_millisecond();
    let after = 1_893_456_000_000;
    let schedule = ScheduledTaskSchedule::Rrule {
        rrule: "FREQ=HOURLY;INTERVAL=4".to_owned(),
        start_at_unix_ms: start,
    };
    let before = Instant::now();
    let expected = set
        .after(
            Timestamp::from_millisecond(after + 1)
                .unwrap()
                .to_zoned(TimeZone::UTC),
        )
        .all(5);
    let baseline = before.elapsed();
    let before = Instant::now();
    for _ in 0..100 {
        let actual = resolve_schedule_runs(&schedule, after, 5).unwrap();
        assert_eq!(
            actual,
            expected
                .dates
                .iter()
                .map(|date| date.timestamp().as_millisecond())
                .collect::<Vec<_>>()
        );
    }
    let average = before.elapsed() / 100;
    println!(
        "scheduled_preview baseline={baseline:?}, seek_average={average:?}, samples=100, dates=5"
    );
    assert!(
        average < baseline,
        "seeking should avoid replaying sixty years of history"
    );
}

#[test]
fn scheduled_preview_should_reject_unbounded_count_work_and_subminute_rules() {
    for rrule in [
        "FREQ=HOURLY;COUNT=10001",
        "FREQ=SECONDLY;COUNT=1",
        "FREQ=DAILY;BYSECOND=0,30",
    ] {
        let schedule = ScheduledTaskSchedule::Rrule {
            rrule: rrule.to_owned(),
            start_at_unix_ms: 1_893_456_000_000,
        };
        assert!(resolve_schedule_runs(&schedule, 1_893_456_000_000 - 1, 5).is_err());
    }
}

#[test]
fn scheduled_preview_should_match_engine_when_seeking_across_calendar_boundaries() {
    use rrule::RRuleSet;
    for (start, after) in [
        ("20240301T013000Z", "2024-03-12T00:00:00Z"),
        ("20241001T013000Z", "2024-11-05T00:00:00Z"),
        ("20240131T013000Z", "2025-03-01T00:00:00Z"),
    ] {
        for rule in [
            "FREQ=HOURLY;INTERVAL=4",
            "FREQ=DAILY;INTERVAL=3",
            "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR",
            "FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=1,15,-1",
            "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29",
        ] {
            let source = format!("DTSTART:{start}\nRRULE:{rule}");
            let set: RRuleSet = source.parse().unwrap();
            let after = after.parse::<Timestamp>().unwrap().as_millisecond();
            let schedule = ScheduledTaskSchedule::Rrule {
                rrule: rule.to_owned(),
                start_at_unix_ms: set.get_dt_start().timestamp().as_millisecond(),
            };
            let expected: Vec<_> = set
                .after(
                    Timestamp::from_millisecond(after + 1)
                        .unwrap()
                        .to_zoned(TimeZone::UTC),
                )
                .all(5)
                .dates
                .iter()
                .map(|date| date.timestamp().as_millisecond())
                .collect();
            assert_eq!(
                resolve_schedule_runs(&schedule, after, 5).unwrap(),
                expected,
                "{source}"
            );
        }
    }
}

#[test]
fn scheduled_preview_preserves_existing_east_eight_rule() {
    // 2029 年最后一日 23:30 东八区。结束时刻与下一次触发相等，必须包含。
    let start = "2029-12-31T15:30:00Z"
        .parse::<Timestamp>()
        .unwrap()
        .as_millisecond();
    let schedule: ScheduledTaskSchedule = serde_json::from_value(json!({
        "type": "rrule",
        "rrule": "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=23;BYMINUTE=30;UNTIL=20300131T153000Z",
        "startAtUnixMs": start,
        "timezone": "Asia/Shanghai"
    }))
    .unwrap();
    let last = "2030-01-31T15:30:00Z"
        .parse::<Timestamp>()
        .unwrap()
        .as_millisecond();
    assert_eq!(
        resolve_schedule_runs(&schedule, start - 1, 5).unwrap(),
        vec![start, last]
    );
    assert!(
        resolve_schedule_runs(&schedule, last, 5)
            .unwrap()
            .is_empty()
    );
    assert!(
        serde_json::to_value(schedule)
            .unwrap()
            .get("timezone")
            .is_none()
    );
}

#[test]
fn scheduled_preview_should_bound_results_and_respect_month_patterns() {
    let start = 1_893_456_000_000; // 2030-01-01 UTC
    for (rule, expected) in [
        (
            "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=0",
            vec!["2030-01-31", "2030-02-28", "2030-03-31"],
        ),
        (
            "FREQ=MONTHLY;BYDAY=2WE,4WE;BYHOUR=9;BYMINUTE=0",
            vec!["2030-01-09", "2030-01-23", "2030-02-13"],
        ),
        (
            "FREQ=WEEKLY;INTERVAL=2;WKST=MO;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0",
            vec!["2030-01-02", "2030-01-04", "2030-01-14"],
        ),
    ] {
        let schedule = ScheduledTaskSchedule::Rrule {
            rrule: rule.to_owned(),
            start_at_unix_ms: start,
        };
        let dates = resolve_schedule_runs(&schedule, start - 1, 3).unwrap();
        let actual: Vec<_> = dates
            .iter()
            .map(|date| {
                Timestamp::from_millisecond(*date)
                    .unwrap()
                    .to_zoned(super::scheduled_tasks::EAST_EIGHT_OFFSET.to_time_zone())
                    .date()
                    .to_string()
            })
            .collect();
        assert_eq!(actual, expected);
        assert!(resolve_schedule_runs(&schedule, start, 6).is_err());
        assert!(resolve_schedule_runs(&schedule, start, 0).is_err());
    }
}

#[test]
fn scheduled_preview_should_stop_at_count_and_inclusive_end_date() {
    for rule in ["FREQ=DAILY;COUNT=2", "FREQ=DAILY;UNTIL=20300102T235959Z"] {
        let start = 1_893_456_000_000;
        let schedule = ScheduledTaskSchedule::Rrule {
            rrule: rule.to_owned(),
            start_at_unix_ms: start,
        };
        assert_eq!(
            resolve_schedule_runs(&schedule, start - 1, 5).unwrap(),
            vec![start, start + 86_400_000]
        );
        assert!(
            resolve_schedule_runs(&schedule, start + 86_400_000, 5)
                .unwrap()
                .is_empty()
        );
    }
}

fn recurring_schedule() -> ScheduledTaskSchedule {
    ScheduledTaskSchedule::Rrule {
        rrule: "FREQ=DAILY".to_owned(),
        start_at_unix_ms: 1_709_971_200_000,
    }
}

fn task_with_runs(run_count: usize) -> ScheduledTask {
    ScheduledTask {
        created_at_unix_ms: 1_700_000_000_000,
        enabled: true,
        id: "scheduled-a".to_owned(),
        last_run_at_unix_ms: None,
        last_run_status: None,
        name: "Daily check".to_owned(),
        next_run_at_unix_ms: Some(1_709_971_200_000),
        project_id: "project-a".to_owned(),
        project_name: "Project A".to_owned(),
        prompt: AgentPromptInput {
            attachments: Vec::new(),
            skills: Vec::new(),
            text: "Inspect the repository".to_owned(),
        },
        runs: (0..run_count)
            .map(|index| ScheduledTaskRun {
                error: None,
                finished_at_unix_ms: Some(1_700_000_000_100 + index as i64),
                id: format!("run-{index}"),
                started_at_unix_ms: 1_700_000_000_000 + index as i64,
                status: ScheduledTaskRunStatus::Started,
                task_id: Some(format!("task-{index}")),
            })
            .collect(),
        schedule: recurring_schedule(),
        turn_options: AgentTurnOptions {
            engine_options: None,
            approval_policy: json!("never"),
            ..AgentTurnOptions::default()
        },
        updated_at_unix_ms: 1_700_000_000_000,
    }
}

#[test]
fn scheduled_tasks_rrule_should_run_at_the_same_hour_each_day() {
    let first_run = validate_and_resolve_next_run(&recurring_schedule(), 1_709_971_199_000)
        .expect("valid rule should resolve");
    let second_run = validate_and_resolve_next_run(&recurring_schedule(), first_run)
        .expect("daily rule should continue");

    assert_eq!(first_run, 1_709_971_200_000);
    assert_eq!(second_run, 1_710_057_600_000);
    assert_eq!(second_run - first_run, 86_400_000);
}

#[test]
fn scheduled_tasks_should_reject_runaway_recurrence() {
    let schedule = ScheduledTaskSchedule::Rrule {
        rrule: "FREQ=SECONDLY".to_owned(),
        start_at_unix_ms: 1_700_000_000_000,
    };

    assert!(validate_and_resolve_next_run(&schedule, 1_699_999_999_000).is_err());
}

#[test]
fn scheduled_tasks_contract_should_reject_cron() {
    let cron = json!({
        "expression": "0 9 * * 1-5",
        "startAtUnixMs": 1_709_992_800_000_i64,
        "timezone": "America/New_York",
        "type": "cron"
    });

    assert!(serde_json::from_value::<ScheduledTaskSchedule>(cron).is_err());
}

#[test]
fn scheduled_task_schedule_should_use_frontend_camel_case_fields() {
    let once = json!({
        "atUnixMs": 2_000_000_000_000_i64,
        "type": "once"
    });
    let recurring = json!({
        "rrule": "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=30",
        "startAtUnixMs": 2_000_000_000_000_i64,
        "type": "rrule"
    });

    let once_schedule = serde_json::from_value::<ScheduledTaskSchedule>(once.clone())
        .expect("once schedule should accept frontend fields");
    let recurring_schedule = serde_json::from_value::<ScheduledTaskSchedule>(recurring.clone())
        .expect("recurring schedule should accept frontend fields");

    assert_eq!(serde_json::to_value(once_schedule).unwrap(), once);
    assert_eq!(serde_json::to_value(recurring_schedule).unwrap(), recurring);
}

#[tokio::test]
async fn scheduled_tasks_should_restore_atomically_with_bounded_runs() {
    let root = std::env::temp_dir().join(format!(
        "codeagent-scheduled-tasks-{}-{}",
        std::process::id(),
        TEST_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let task = task_with_runs(MAX_SCHEDULED_TASK_RUNS + 5);

    write_scheduled_tasks(&root, &[task])
        .await
        .expect("scheduled tasks should persist");
    let restored = read_scheduled_tasks(&root)
        .await
        .expect("scheduled tasks should restore");

    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].runs.len(), MAX_SCHEDULED_TASK_RUNS);
    assert_eq!(restored[0].runs[0].id, "run-5");
    assert_eq!(restored[0].runs.last().unwrap().id, "run-24");

    tokio::fs::remove_dir_all(root)
        .await
        .expect("test directory should clean up");
}
