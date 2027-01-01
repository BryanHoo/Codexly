#![allow(clippy::module_name_repetitions)]
use thiserror::Error;

/// 解析 iCalendar 重复规则或规则集时遇到的输入错误。
#[derive(Error, Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    /// 无法识别或加载 `TZID` 指定的时区。
    #[error("`{0}` is not a valid timezone.")]
    InvalidTimezone(String),
    /// 属性值无法解析为有效的日期或时间。
    #[error("`{value}` is not a valid datetime format for `{property}`.")]
    InvalidDateTime {
        /// 输入中的原始日期或时间。
        value: String,
        /// 包含该值的 iCalendar 属性名。
        property: String,
    },
    /// 输入不符合 iCalendar 的日期或日期时间格式。
    #[error("`{0}` is not a valid datetime format.")]
    InvalidDateTimeFormat(String),
    /// 日期时间在指定的本地时区中无效。
    #[error("{property}:{value} is not a valid datetime in local timezone.")]
    InvalidDateTimeInLocalTimezone {
        /// 输入中的本地日期时间。
        value: String,
        /// 包含该值的 iCalendar 属性名。
        property: String,
    },
    /// 本地日期时间对应两个可能的时刻。
    #[error("{property}:{value} is not a valid datetime in local timezone. This value is ambiguous and can be `{date1}` or `{date2}`")]
    DateTimeInLocalTimezoneIsAmbiguous {
        /// 输入中的本地日期时间。
        value: String,
        /// 包含该值的 iCalendar 属性名。
        property: String,
        /// 第一个候选时刻的文本表示。
        date1: String,
        /// 第二个候选时刻的文本表示。
        date2: String,
    },
    /// `FREQ` 的文本值无法识别。
    #[error("`{0}` is not a valid frequency.")]
    InvalidFrequency(String),
    /// 无法识别输入的星期缩写。
    #[error("`{0}` is not a valid weekday. Valid values are `MO`, `TU`, `WE`, `TH`, `FR`, `SA` and `SU`.")]
    InvalidWeekday(String),
    /// `WKST` 指定的每周起始日无效。
    #[error("`{0}` is not a valid weekday start. Valid values are `MO`, `TU`, `WE`, `TH`, `FR`, `SA` and `SU`.")]
    InvalidWeekdayStart(String),
    /// `BYEASTER` 无法解析为相对复活节的天数偏移。
    #[error("`{0}` is not a valid BYEASTER value.")]
    InvalidByEaster(String),
    /// `INTERVAL` 无法解析为整数间隔。
    #[error("`{0}` is not a valid INTERVAL value.")]
    InvalidInterval(String),
    /// `COUNT` 无法解析为整数次数。
    #[error("`{0}` is not a valid COUNT value.")]
    InvalidCount(String),
    /// `BYHOUR` 无法解析为小时列表。
    #[error("`{0}` is not a valid BYHOUR value. Expected a comma-separated list of values in range 0..=23, e.g. `1,3,4`")]
    InvalidByHour(String),
    /// `BYWEEKNO` 无法解析为周序号列表。
    #[error("`{0}` is not a valid BYWEEKNO value. Expected a comma-separated list of values in range -53..=53, e.g. `-1,30,53`")]
    InvalidByWeekNo(String),
    /// `BYYEARDAY` 无法解析为年内日序号列表。
    #[error("`{0}` is not a valid BYYEARDAY value. Expected a comma-separated list of values in range -366..=366, e.g. `-100,`")]
    InvalidByYearDay(String),
    /// `BYMONTHDAY` 无法解析为月内日序号列表。
    #[error("`{0}` is not a valid BYMONTHDAY value. Expected a comma-separated list of values in range -31..=31, e.g. `-30,10`")]
    InvalidByMonthDay(String),
    /// `BYMONTH` 无法解析为月份列表。
    #[error("`{0}` is not a valid BYMONTH value. Expected a comma-separated list of values in range 1..=12, e.g. `6,9,10`")]
    InvalidByMonth(String),
    /// `BYMINUTE` 无法解析为分钟列表。
    #[error("`{0}` is not a valid BYMINUTE value. Expected a comma-separated list of values in range 0..=59, e.g. `0,15,30,45`")]
    InvalidByMinute(String),
    /// `BYSECOND` 无法解析为秒数列表。
    #[error("`{0}` is not a valid BYSECOND value. Expected a comma-separated list of values in range 0..=59, e.g. `0,15,30,45`")]
    InvalidBySecond(String),
    /// `BYSETPOS` 无法解析为候选位置列表。
    #[error("`{0}` is not a valid BYSETPOS value. Expected a comma-separated list of integers, e.g. `-3,1`")]
    InvalidBySetPos(String),
    /// 缺少指定的必填属性。
    #[error("The property `{0}` wasn't found, and it is required.")]
    MissingProperty(String),
    /// 属性参数不符合 `键=值` 格式。
    #[error(
        "`{0}` is a malformed property parameter. Parameter should be specified as `key=value`"
    )]
    InvalidParameterFormat(String),
    /// 无法识别属性参数。
    #[error("`{0}` is not a valid property parameter.")]
    UnrecognizedParameter(String),
    /// 同一个属性或参数被指定了多次。
    #[error("Found duplicate property for `{0}`, properties and parameters need to be unique.")]
    DuplicateProperty(String),
    /// 规则集缺少用于开始迭代的 `DTSTART`。
    #[error("Missing start date. There needs to be a unique start date which the iteration can start from.")]
    MissingStartDate,
    /// 规则集缺少可生成发生时刻的 `RRULE` 或 `RDATE`。
    #[error("Missing date generation property. There needs to be at least one `RRULE` or `RDATE` to generate occurrences.")]
    MissingDateGenerationRules,
    /// `RRULE` 或 `EXRULE` 属性行包含参数。
    #[error("Property parameters aren't supported for RRULE / EXRULE, found parameters: `{0}`")]
    PropertyParametersNotSupported(String),
    /// 属性名不在规则集支持的范围内。
    #[error(
        "`{0}` is not a valid property name, expected one of: `RRULE,EXRULE,DTSTART,RDATE,EXDATE`"
    )]
    UnrecognizedPropertyName(String),
    /// `DTSTART` 和 `UNTIL` 的值类型不一致。
    #[error(
        "The value of `DTSTART` and `UNTIL` needs to match. Both need to be either a `DATE` or `DATE-TIME`"
    )]
    DtStartUntilMismatchValue,
    /// 本地时间格式的 `DTSTART` 与 UTC 格式的 `UNTIL` 不匹配。
    #[error(
        "The value of `DTSTART` was specified in local timezone, but `UNTIL` was specified with a zulu time when it had to be specified in local time as well"
    )]
    DtStartUntilMismatchTimezone,
    /// 属性的实际值与其参数声明不符。
    #[error("Property parameter `{parameter}` was set to have value `{parameter_value}`, but found `{found_value}` ")]
    ParameterValueMismatch {
        /// 声明值类型的参数名。
        parameter: String,
        /// 参数声明的值。
        parameter_value: String,
        /// 输入中的实际属性值。
        found_value: String,
    },
}
