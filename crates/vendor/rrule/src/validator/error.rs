#![allow(clippy::module_name_repetitions)]

use thiserror::Error;

use crate::Frequency;

/// 检查重复规则是否满足 iCalendar 约束和迭代器取值限制时产生的错误。
#[derive(Error, Debug, Clone, PartialEq, Eq)]
pub enum ValidationError {
    /// 使用 `BYSETPOS` 时缺少另一个 `BY*` 规则部分。
    #[error("BYSETPOS should only be used in conjunction with another BYxxx rule part.")]
    BySetPosWithoutByRule,
    /// 规则字段包含明确禁止的值。
    #[error("`{field}` can't be `{value}`, must be larger or smaller then `{value}`.")]
    InvalidFieldValue {
        /// 包含无效值的规则字段名。
        field: String,
        /// 该字段禁止使用的值。
        value: String,
    },
    /// 字段值超出允许范围。
    #[error(
        "`{field}` is `{value}`, but is not allowed outside the range: `{start_idx}..={end_idx}`."
    )]
    InvalidFieldValueRange {
        /// 超出范围的规则字段名。
        field: String,
        /// 超出范围的值。
        value: String,
        /// 允许范围的下界，包含该值。
        start_idx: String,
        /// 允许范围的上界，包含该值。
        end_idx: String,
    },
    /// 字段值超出当前重复频率允许的范围。
    #[error(
        "`{field}` is `{value}`, but with the current frequency ({freq}) is not allowed \
            outside the range: `{start_idx}..={end_idx}`."
    )]
    InvalidFieldValueRangeWithFreq {
        /// 超出范围的规则字段名。
        field: String,
        /// 超出范围的值。
        value: String,
        /// 决定允许范围的重复频率。
        freq: Frequency,
        /// 允许范围的下界，包含该值。
        start_idx: String,
        /// 允许范围的上界，包含该值。
        end_idx: String,
    },
    /// 当前重复频率不允许使用指定的 `BY*` 规则部分。
    #[error("`{by_rule}` can not be used with the current frequency ({freq}).")]
    InvalidByRuleAndFrequency {
        /// 与频率不兼容的规则部分。
        by_rule: String,
        /// 规则指定的重复频率。
        freq: Frequency,
    },
    /// `UNTIL` 指定的截止时刻早于 `DTSTART`。
    #[error("`UNTIL` is `{until}`, but `DTSTART` (`{dt_start}`) is later. That should not be happening.")]
    UntilBeforeStart {
        /// 截止时刻的 RFC 3339 表示。
        until: String,
        /// 起始时刻的 RFC 3339 表示。
        dt_start: String,
    },
    /// `INTERVAL` 超出迭代器支持的间隔。
    #[error(
        "`INTERVAL` is `{0}`, is higher than expected, make sure this is correct. \
            See 'validator limits' in docs for more info."
    )]
    TooBigInterval(u16),
    /// `DTSTART` 的年份超出迭代器支持的范围。
    #[error(
        "`DTSTART` year is `{0}`, is higher/lower than expected, make sure this is correct. \
            See 'validator limits' in docs for more info."
    )]
    StartYearOutOfRange(i32),
    /// 无法根据规则生成候选时间集合。
    #[error(
        "Unable to generate a timeset for the RRULE. Please specify a BYHOUR, BYMINUTE or BYSECOND"
    )]
    UnableToGenerateTimeset,
    /// 启用 `BYEASTER` 时缺少 `BYHOUR`、`BYMINUTE` 或 `BYSECOND`。
    #[cfg(feature = "by-easter")]
    #[error("`BYEASTER` can only be used when `BYHOUR`, `BYMINUTE` and `BYSECOND` are set.")]
    InvalidByRuleWithByEaster,
    /// `UNTIL` 的时区与 `DTSTART` 的时区约束不兼容。
    #[error(
        "The value of `DTSTART` was specified in {dt_start_tz} timezone, but `UNTIL` was specified in timezone {until_tz}. Allowed timezones for `UNTIL` with the given start date timezone are: `{expected:?}`"
    )]
    DtStartUntilMismatchTimezone {
        /// 起始时刻的时区标签。
        dt_start_tz: String,
        /// 截止时刻的实际时区标签。
        until_tz: String,
        /// 给定起始时区时允许使用的截止时区标签。
        expected: Vec<String>,
    },
}
