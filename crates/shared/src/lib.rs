//! 本机协议使用的值类型、边界校验和文件工具。此层不持有应用目录、任务状态或业务存储。
use jiff::civil::Date;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::PathBuf};

pub mod atomic_file;
pub mod encoding;
pub mod task_activity;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporaryWorkspaceSettings {
    pub root_path: PathBuf,
}

pub fn is_valid_day(day: &str) -> bool {
    day.len() == 10 && Date::strptime("%Y-%m-%d", day).is_ok_and(|date| date.to_string() == day)
}

pub fn valid_preference(key: &str, value: &str) -> bool {
    (key.starts_with("codeagent.") || key.starts_with("codeagent:"))
        && key.len() <= 512
        && !key.contains(['\0', '\r', '\n'])
        && value.len() <= 1024 * 1024
}

pub fn valid_preference_updates(updates: &BTreeMap<String, Option<String>>) -> bool {
    updates
        .iter()
        .all(|(key, value)| valid_preference(key, value.as_deref().unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_inputs_are_checked_before_they_are_queued_or_used_as_file_names() {
        let mut updates =
            BTreeMap::from([("codeagent.test".to_string(), Some("旧设置".to_string()))]);
        assert!(valid_preference_updates(&updates));
        updates.insert("codeagent:invalid\n".into(), None);
        assert!(!valid_preference_updates(&updates));
        assert!(!valid_preference(
            "codeagent.test",
            &"x".repeat(1024 * 1024 + 1)
        ));
        assert!(is_valid_day("2024-02-29"));
        assert!(!is_valid_day("2025-02-29"));
        assert!(!is_valid_day("../2025-01-01"));
    }
}
