pub(super) mod cli;
mod vendor;
use super::*;
use agent_client_protocol::{
    Agent, UntypedMessage,
    v1::{
        ConnectionTo,
        schema::{AgentCapabilities, QuotaPool, QuotaStatusRequest, QuotaStatusUpdateNotification},
    },
};
use tokio::{
    sync::watch,
    time::{Duration, timeout},
};

const WAIT: Duration = Duration::from_secs(10);

pub(super) fn unavailable(reason: &str) -> Value {
    json!({"fiveHour":null,"sevenDay":null,"meters":[],"reason":reason})
}

fn percent(value: f64) -> Value {
    let value = value.clamp(0., 100.);
    if value.fract() == 0. {
        json!(value as u8)
    } else {
        json!(value)
    }
}

fn reset(s: &str) -> Option<String> {
    // 只有日期时保留原始精度，带时区的时间统一成 UTC 毫秒。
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

fn label(s: &str, limit: usize) -> String {
    let mut units = 0;
    s.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= limit
        })
        .collect()
}

fn project(pools: &[QuotaPool]) -> Value {
    let mut view = json!({"fiveHour":null,"sevenDay":null,"reason":null});
    let mut meters = Vec::new();
    for (i, pool) in pools.iter().enumerate() {
        for meter in &pool.meters {
            let used = meter.used_percent.or_else(|| {
                let limit = meter.limit.filter(|n| *n > 0.)?;
                meter
                    .remaining
                    .map(|r| 100. - r / limit * 100.)
                    .or_else(|| meter.used.map(|u| u / limit * 100.))
            });
            let remaining = used.filter(|n| n.is_finite()).map(|n| percent(100. - n));
            let at = meter.resets_at.as_deref().and_then(reset);
            // 主窗口只接受首个池的明确周期，其他池、未知值和重复周期独立保留。
            let key = match meter.window.as_deref() {
                Some("PT5H") => Some("fiveHour"),
                Some("P7D") => Some("sevenDay"),
                _ => None,
            };
            if let Some(key) = key.filter(|k| i == 0 && view[*k].is_null() && remaining.is_some()) {
                view[key] = json!(remaining);
                if let Some(at) = at {
                    view[format!("{key}ResetAt")] = json!(at);
                }
            } else if meters.len() < 64 {
                let title = [
                    pool.label.as_deref(),
                    meter.label.as_deref().or(meter.window.as_deref()),
                ]
                .into_iter()
                .flatten()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
                let mut item = json!({"label":if title.is_empty() {"额度".to_owned()}else{label(&title,128)},"remaining":remaining});
                if let Some(at) = at {
                    item["resetAt"] = json!(at);
                }
                meters.push(item);
            }
        }
    }
    if !meters.is_empty() {
        view["meters"] = Value::Array(meters);
    } else if view["fiveHour"].is_null() && view["sevenDay"].is_null() {
        view["reason"] = json!("NO_ACCOUNT_LIMITS");
    }
    view
}

pub(super) fn notification(data: &Value) -> Option<Value> {
    let update: QuotaStatusUpdateNotification = serde_json::from_value(data.clone()).ok()?;
    Some(project(&update.pools))
}

fn valid_extension(view: &Value) -> bool {
    let number = |v: Option<&Value>| {
        v.is_some_and(|v| v.is_null() || v.as_f64().is_some_and(|n| (0.0..=100.).contains(&n)))
    };
    let date = |v: &Value| v.as_str().and_then(reset).is_some();
    let time = |v: &Value| {
        v.as_str().is_some_and(|s| {
            s.len() == 5 && s.as_bytes()[2] == b':' && s.parse::<jiff::civil::Time>().is_ok()
        })
    };
    number(view.get("fiveHour"))
        && number(view.get("sevenDay"))
        && view
            .get("reason")
            .is_some_and(|v| v.is_null() || v.is_string())
        && view.as_object().is_some_and(|map| {
            map.iter().all(|(key, value)| match key.as_str() {
                "fiveHour" | "sevenDay" | "reason" => true,
                "fiveHourResetAt" | "sevenDayResetAt" => date(value),
                "tier" => value
                    .as_str()
                    .is_some_and(|s| (1..=64).contains(&s.encode_utf16().count())),
                "workdaySchedule" => {
                    value.as_object().is_some_and(|o| o.len() == 3)
                        && time(&value["startTime"])
                        && time(&value["endTime"])
                        && value["timeZone"].as_str().is_some_and(|s| {
                            !s.is_empty()
                                && s.len() <= 64
                                && s.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b"_+/-".contains(&b))
                        })
                }
                "meters" => value.as_array().is_some_and(|a| {
                    a.len() <= 64
                        && a.iter().all(|m| {
                            m["label"]
                                .as_str()
                                .is_some_and(|s| s.encode_utf16().count() <= 128)
                                && number(m.get("remaining"))
                                && m.as_object().is_some_and(|o| {
                                    o.iter().all(|(k, v)| match k.as_str() {
                                        "label" | "remaining" => true,
                                        "resetAt" => date(v),
                                        "unlimited" => v.is_boolean(),
                                        _ => false,
                                    })
                                })
                        })
                }),
                _ => false,
            })
        })
}

pub(super) async fn read(
    cx: &ConnectionTo<Agent>,
    engine: &str,
    caps: &AgentCapabilities,
    updates: watch::Sender<Option<Value>>,
) -> Result<Value> {
    let extension = caps
        .meta
        .as_ref()
        .is_some_and(|m| m.get("codexly/account-quota") == Some(&json!(1)));
    if caps.quota.is_some() {
        // 只订阅本次查询期间的完整快照，迟到的 RPC 响应不能覆盖更新。
        let rx = updates.subscribe();
        if let Ok(Ok(response)) = timeout(
            WAIT,
            cx.send_request(QuotaStatusRequest::new()).block_task(),
        )
        .await
        {
            return Ok(rx
                .borrow()
                .clone()
                .unwrap_or_else(|| project(&response.pools)));
        }
        if !extension {
            return Err(FAILED);
        }
    }
    // 原厂适配器未提供标准额度时，交给外层的本机 CLI 查询，第三方扩展不参与。
    if matches!(engine, "codex" | "claude") {
        return Err(FAILED);
    }
    if !extension {
        return Ok(unavailable("UNSUPPORTED"));
    }
    let request = UntypedMessage::new("_codexly/account/quota", json!({})).map_err(|_| FAILED)?;
    let view = timeout(WAIT, cx.send_request(request).block_task())
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    valid_extension(&view).then_some(view).ok_or(FAILED)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_preserves_date_precision_and_rejects_ambiguous_resets() {
        assert_eq!(reset("2028-02-29").as_deref(), Some("2028-02-29"));
        for text in [
            "2027-02-29",
            "2027-01-15T08:00:00",
            "2027-01-15 08:00:00Z",
            "2027-01-15T08:00Z",
        ] {
            assert_eq!(reset(text), None, "{text}");
        }
        assert_eq!(
            reset("2027-01-15T00:30:00+08:00").as_deref(),
            Some("2027-01-14T16:30:00.000Z")
        );
    }

    #[test]
    fn quota_does_not_infer_periods_from_ids_or_expose_unknown_fields() {
        let meter = json!({"meterId":"PT5H","limit":0,"used":0,"_meta":{"secret":"private"}});
        let mut meters = vec![meter; 65];
        meters.push(json!({"meterId":"last","window":"P7D","usedPercent":5}));
        let view = notification(&json!({"pools":[{"poolId":"private","meters":meters}]})).unwrap();
        assert!(view["fiveHour"].is_null());
        assert_eq!(view["sevenDay"], 95);
        assert_eq!(view["meters"].as_array().unwrap().len(), 64);
        assert!(view["meters"][0]["remaining"].is_null());
        assert!(!view.to_string().contains("private"));
        assert!(valid_extension(&view));
        let mut invalid = view;
        invalid["meters"][0]["secret"] = json!("private");
        assert!(!valid_extension(&invalid));
        assert_eq!(project(&[])["reason"], "NO_ACCOUNT_LIMITS");
    }
}
