use super::*;

fn reset_at(v: &Value, seconds: bool) -> Option<String> {
    if let Some(s) = v.as_str() {
        return reset(s);
    }
    let n = v.as_f64()?;
    let ms = if seconds { n * 1000. } else { n };
    if ms <= 0. {
        return None;
    }
    Some(format!(
        "{:.3}",
        jiff::Timestamp::from_millisecond(ms as i64).ok()?
    ))
}

fn window(view: &mut Value, key: &str, remaining: Value, reset: Option<String>) {
    view[key] = remaining;
    let field = format!("{key}ResetAt");
    if let Some(s) = reset {
        view[field] = json!(s);
    } else if let Some(fields) = view.as_object_mut() {
        fields.remove(&field);
    }
}

fn codex(data: &Value, view: &mut Value, meters: &mut Vec<Value>) {
    let buckets = &data["rateLimitsByLimitId"];
    let main = if buckets["codex"].is_null() {
        &data["rateLimits"]
    } else {
        &buckets["codex"]
    };
    let mut append = |limits: &Value, bucket: Option<&str>| {
        for meter in [&limits["primary"], &limits["secondary"]] {
            let Some(minutes) = meter["windowDurationMins"].as_f64().filter(|n| *n > 0.) else {
                continue;
            };
            let remaining = json!(meter["usedPercent"].as_f64().map(|n| percent(100. - n)));
            // Codex 的重置时间以秒为单位。独立桶即使周期相同也不能覆盖主桶。
            let at = reset_at(&meter["resetsAt"], true);
            match (bucket, minutes) {
                (None, 300.) => window(view, "fiveHour", remaining, at),
                (None, 10080.) => window(view, "sevenDay", remaining, at),
                (Some(_), _) if remaining.is_null() || at.is_none() => continue,
                _ => {
                    let duration = match minutes {
                        300. => "5h".into(),
                        10080. => "7d".into(),
                        _ => format!("{} min", meter["windowDurationMins"]),
                    };
                    let title = match bucket {
                        Some(name) => format!(
                            "{} · {duration}",
                            label(name, 125usize.saturating_sub(duration.len()))
                        ),
                        None => duration,
                    };
                    let mut item = json!({"label":title,"remaining":remaining});
                    if let Some(s) = at {
                        item["resetAt"] = json!(s);
                    }
                    meters.push(item);
                }
            }
        }
    };
    append(main, None);
    for (id, limits) in buckets
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(id, _)| *id != "codex" && main["limitId"] != id.as_str())
        .take(31)
    {
        let name = limits["limitName"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(id);
        append(limits, Some(name));
    }
}

fn claude(limits: &Value, view: &mut Value, meters: &mut Vec<Value>) {
    let remaining = |m: &Value| m["utilization"].as_f64().map(|n| percent(100. - n));
    for (source, key) in [("five_hour", "fiveHour"), ("seven_day", "sevenDay")] {
        let m = &limits[source];
        window(
            view,
            key,
            json!(remaining(m)),
            reset_at(&m["resets_at"], false),
        );
    }
    let mut add = |name: &str, m: &Value| {
        if let (Some(value), Some(at)) = (remaining(m), reset_at(&m["resets_at"], false)) {
            meters.push(json!({"label":label(name,128),"remaining":value,"resetAt":at}));
        }
    };
    for key in ["seven_day_oauth_apps", "seven_day_opus", "seven_day_sonnet"] {
        add(key, &limits[key]);
    }
    for m in limits["model_scoped"]
        .as_array()
        .into_iter()
        .flatten()
        .take(32)
    {
        if let Some(name) = m["display_name"].as_str().filter(|s| !s.trim().is_empty()) {
            add(name, m);
        }
    }
}

pub(super) fn project(engine: &str, data: &Value) -> Value {
    let mut view = json!({"fiveHour":null,"sevenDay":null,"reason":null});
    let mut meters = Vec::new();
    match engine {
        "codex" => codex(data, &mut view, &mut meters),
        "claude" if data["rate_limits_available"] == true => {
            claude(&data["rate_limits"], &mut view, &mut meters)
        }
        "acp-github-copilot-cli" => {
            for (key, m) in data["quotaSnapshots"]
                .as_object()
                .into_iter()
                .flatten()
                .take(32)
            {
                let unlimited = m["entitlementRequests"].as_f64() == Some(-1.0);
                let remaining = if unlimited {
                    None
                } else {
                    m["remainingPercentage"].as_f64().map(percent)
                };
                let mut item =
                    json!({"label":label(key,128),"remaining":remaining,"unlimited":unlimited});
                if let Some(at) = reset_at(&m["resetDate"], false) {
                    item["resetAt"] = json!(at);
                }
                meters.push(item);
            }
            if meters.is_empty() {
                return unavailable("NO_ACCOUNT_LIMITS");
            }
        }
        _ => return unavailable("NO_ACCOUNT_LIMITS"),
    }
    if !meters.is_empty() {
        view["meters"] = Value::Array(meters);
    }
    view
}
