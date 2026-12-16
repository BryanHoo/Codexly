use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type"
)]
pub enum ScheduledTaskSchedule {
    #[serde(rename = "once")]
    Once { at_unix_ms: i64 },
    #[serde(rename = "rrule")]
    Rrule {
        rrule: String,
        start_at_unix_ms: i64,
    },
}
