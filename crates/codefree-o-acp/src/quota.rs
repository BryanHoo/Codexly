use crate::*;

pub const PATH: &str = "/api/aebackend/quota/v1/me";

fn reset(v: &Value) -> Option<String> {
    if let Some(n) = v.as_f64().filter(|n| *n > 0.) {
        return timestamp(&json!(if n < 1e11 {
            (n * 1000.) as i64
        } else {
            n as i64
        }));
    }
    let s = v.as_str()?;
    if s.len() == 10 && s.parse::<jiff::civil::Date>().is_ok() {
        return Some(s.to_owned());
    }
    if !matches!(s.as_bytes().get(10), Some(b'T' | b't'))
        || s.as_bytes().get(16) != Some(&b':')
        || s.contains('[')
    {
        return None;
    }
    Some(format!("{:.3}", s.parse::<jiff::Timestamp>().ok()?))
}

fn display_time(iso: &str) -> String {
    iso.get(..19).map_or_else(
        || iso.to_owned(),
        |s| format!("{} UTC", s.replace('T', " ")),
    )
}

pub fn view(data: &Value) -> Value {
    let mut view = json!({"reason":data["statusReason"].as_str()});
    for key in ["fiveHour", "sevenDay"] {
        let meter = &data[key];
        view[key] = json!(
            meter["usagePercent"]
                .as_f64()
                .map(|n| (100. - n).clamp(0., 100.))
        );
        if let Some(at) = reset(&meter["resetAt"]) {
            view[format!("{key}ResetAt")] = json!(at);
        }
    }
    let level = &data["level"];
    if let Some(tier) = [&level["displayName"], &level["level"]]
        .into_iter()
        .filter_map(Value::as_str)
        .find(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 64)
    {
        view["tier"] = json!(tier.trim());
    }
    let schedule = &data["quotaWorkTime"];
    let zone = text(&schedule["timeZone"]);
    if (1..=64).contains(&zone.len())
        && zone
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_+/-".contains(&b))
        && ["startTime", "endTime"].iter().all(|key| {
            let s = text(&schedule[key]);
            s.len() == 5 && s.as_bytes()[2] == b':' && s.parse::<jiff::civil::Time>().is_ok()
        })
    {
        view["workdaySchedule"] = json!({"startTime":schedule["startTime"],"endTime":schedule["endTime"],"timeZone":zone});
    }
    view
}

pub fn summary(data: &Value) -> String {
    let view = view(data);
    let reason = match text(&view["reason"]) {
        "OUTSIDE_GRAY_SCOPE" => "当前账号未纳入额度灰度范围",
        "OUTSIDE_WORK_TIME" => "当前不在额度限制时段",
        "VIP" => "当前账号享有额度豁免",
        "CONFIG_UNAVAILABLE" => "额度配置暂不可用",
        s => s,
    };
    let mut lines = vec![];
    if !reason.is_empty() {
        lines.push(reason.to_owned());
    }
    for (key, label) in [("sevenDay", "周"), ("fiveHour", "5 小时")] {
        let at = view[format!("{key}ResetAt")].as_str();
        let remaining = view[key].as_f64();
        if remaining.is_none() && !reason.is_empty() && at.is_none() {
            continue;
        }
        let value = remaining.map_or_else(
            || "暂无数据".to_owned(),
            |n| format!("剩余 {}%", (n * 1000.).round() / 1000.),
        );
        let time = at.map_or_else(String::new, |t| format!(" · 刷新时间 {}", display_time(t)));
        lines.push(format!("{label}额度{value}{time}"));
    }
    lines.join("\n")
}

fn label(period: &str) -> Option<&'static str> {
    match period {
        "7D" => Some("周"),
        "5H" => Some("5 小时"),
        _ => None,
    }
}

fn describe(name: &str, meter: &Value, fallback: &Value) -> String {
    let mut fields = vec![format!("{name}额度")];
    if let Some(n) = meter["usagePercent"].as_f64().filter(|n| *n >= 0.) {
        fields.push(format!("已用 {n}%"));
    }
    for (key, prefix) in [("used", "已用"), ("limit", "上限")] {
        if let Some(n) = meter.get(key).unwrap_or(&fallback[key]).as_u64() {
            let mut value = n.to_string();
            for i in (1..value.len()).rev().skip(2).step_by(3) {
                value.insert(i, ',');
            }
            fields.push(format!("{prefix} {value} token"));
        }
    }
    if let Some(iso) = reset(meter.get("resetAt").unwrap_or(&fallback["resetAt"])) {
        fields.push(format!("重置时间 {}", display_time(&iso)));
    }
    fields.join(" · ")
}

pub fn notice(event: &str, p: &Value) -> Option<Value> {
    let warning = &p["notification"];
    if event == "codefree.quota.warning" {
        let name = label(text(&warning["period"]))?;
        let (severity, suffix) = if p["exhausted"] == true {
            ("error", "额度已耗尽")
        } else {
            ("warning", "额度预警")
        };
        return Some(
            json!({"sessionUpdate":"notice","severity":severity,"title":format!("CodeFree O {name}{suffix}"),
            "description":describe(name,warning,&Value::Null)}),
        );
    }
    let primary = &p["period"];
    let mut seen = vec![];
    let mut lines = vec![];
    for period in std::iter::once(primary).chain(array(&p["periods"])) {
        if seen.contains(&period) {
            continue;
        }
        seen.push(period);
        let Some(name) = label(text(period)) else {
            continue;
        };
        let detail = array(&p["periodDetails"])
            .iter()
            .find(|v| v["period"] == *period)
            .unwrap_or(&Value::Null);
        lines.push(describe(
            name,
            detail,
            if primary == period { p } else { &Value::Null },
        ));
    }
    (!lines.is_empty()).then(||json!({"sessionUpdate":"notice","title":"CodeFree O 额度已耗尽","severity":"error","description":lines.join("\n")}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_quota_keeps_only_valid_window_fields() {
        let data = json!({"sevenDay":{"usagePercent":17.5,"resetAt":"2027-01-16T10:00:00+08:00"},
            "fiveHour":{"usagePercent":110,"resetAt":"2027-01-01T12:00:00"},
            "quotaWorkTime":{"startTime":"08:00","endTime":"17:00","timeZone":"Asia/Shanghai","extra":true}});
        assert_eq!(
            view(&data),
            json!({"fiveHour":0.0,"sevenDay":82.5,"sevenDayResetAt":"2027-01-16T02:00:00.000Z","reason":null,
            "workdaySchedule":{"startTime":"08:00","endTime":"17:00","timeZone":"Asia/Shanghai"}})
        );
        assert!(summary(&data).contains("周额度剩余 82.5% · 刷新时间 2027-01-16 02:00:00 UTC"));
        assert_eq!(reset(&json!(1800000000)), reset(&json!(1800000000000_i64)));
        assert_eq!(reset(&json!("2027-02-29")), None);
        assert_eq!(
            summary(&json!({"statusReason":"OUTSIDE_GRAY_SCOPE"})),
            "当前账号未纳入额度灰度范围"
        );
        let message = notice(
            "codefree.quota.exhausted",
            &json!({"period":"7D","used":8500,"periods":["7D","5H"]}),
        )
        .unwrap();
        assert_eq!(
            message["description"],
            "周额度 · 已用 8,500 token\n5 小时额度"
        );
    }
}
