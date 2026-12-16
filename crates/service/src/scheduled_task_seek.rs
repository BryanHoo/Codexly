use jiff::{SignedDuration, Timestamp, civil::Date};
use rrule::{Frequency, RRuleSet};

/// 无限规则跳到当前周期之前，保留原始间隔相位和已经验证的 BY* 默认值。
/// COUNT 必须从原始起点计数，因此继续使用原始集合。
pub(super) fn seek_recurrence(set: RRuleSet, after: Timestamp) -> RRuleSet {
    let Some(rule) = set.get_rrule().first() else {
        return set;
    };
    if rule.get_count().is_some() {
        return set;
    }
    let start = set.get_dt_start();
    let zone = start.time_zone();
    let local_start = start.datetime();
    let local_after = after.to_zoned(zone.clone()).datetime();
    if local_after <= local_start {
        return set;
    }
    let interval = i64::from(rule.get_interval());
    let elapsed_seconds = local_after.duration_since(local_start).as_secs();
    // 留出一个完整周期，避免月内多选、周起点或夏令时边界漏掉当前周期的候选。
    let periods = |value: i64| (value / interval - 1).max(0) * interval;
    let seconds_per_period = match rule.get_freq() {
        Frequency::Secondly => Some(1),
        Frequency::Minutely => Some(60),
        Frequency::Hourly => Some(3_600),
        Frequency::Daily => Some(86_400),
        Frequency::Weekly => Some(604_800),
        Frequency::Monthly | Frequency::Yearly => None,
    };
    let candidate = match seconds_per_period {
        Some(unit) => local_start
            .checked_add(SignedDuration::from_secs(
                periods(elapsed_seconds / unit) * unit,
            ))
            .ok(),
        None if rule.get_freq() == Frequency::Monthly => {
            let months = (i64::from(local_after.year()) - i64::from(local_start.year())) * 12
                + i64::from(local_after.month())
                - i64::from(local_start.month());
            let index = i64::from(local_start.year()) * 12
                + i64::from(local_start.month() - 1)
                + periods(months);
            i16::try_from(index / 12).ok().and_then(|year| {
                Date::new(year, (index % 12 + 1) as i8, 1)
                    .ok()
                    .map(|date| date.at(0, 0, 0, 0))
            })
        }
        None => {
            let year = i64::from(local_start.year())
                + periods(i64::from(local_after.year()) - i64::from(local_start.year()));
            i16::try_from(year)
                .ok()
                .and_then(|year| Date::new(year, 1, 1).ok().map(|date| date.at(0, 0, 0, 0)))
        }
    };
    let Some(candidate) = candidate.and_then(|value| zone.to_zoned(value).ok()) else {
        return set;
    };
    if candidate <= *start {
        return set;
    }
    // 使用已校验规则而非重新 parse，避免新起点覆盖隐式星期、月日或执行时刻。
    RRuleSet::new(candidate).rrule(rule.clone())
}
