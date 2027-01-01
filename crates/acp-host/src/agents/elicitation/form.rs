use super::*;
use regex::{Regex, RegexBuilder};
use std::sync::LazyLock;

pub(super) type Patterns = HashMap<String, Regex>;

pub(super) fn safe_url(raw: &str) -> Option<reqwest::Url> {
    static UNSAFE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\s\\\p{Cc}\p{Cf}]").unwrap());
    let (scheme, _) = raw.split_once("://")?;
    if UNSAFE.is_match(raw)
        || !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
    {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    (url.has_host() && url.username().is_empty() && url.password().is_none()).then_some(url)
}

fn options(schema: &Value) -> Option<Vec<Value>> {
    let choices = schema.get("oneOf").or_else(|| schema.get("anyOf"));
    let entries = choices.unwrap_or(&schema["enum"]).as_array()?;
    let names = schema.get("enumNames");
    if entries.is_empty()
        || (choices.is_none()
            && names.is_some_and(|v| v.as_array().is_none_or(|a| a.len() != entries.len())))
    {
        return None;
    }
    let mut seen = BTreeSet::new();
    entries
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let (value, label) = if choices.is_some() {
                (
                    item["const"].as_str()?,
                    item["title"].as_str().filter(|t| !t.is_empty())?,
                )
            } else {
                let value = item.as_str()?;
                (
                    value,
                    match names {
                        Some(names) => names[i].as_str()?,
                        None => value,
                    },
                )
            };
            if !seen.insert(value) {
                return None;
            }
            let mut option = json!({"value":value,"label":if label.is_empty(){"“”"}else{label}});
            if let Some(desc) = item["description"].as_str() {
                option["description"] = json!(desc)
            }
            Some(option)
        })
        .collect()
}

fn field(id: &str, s: &Value, required: bool) -> Option<Value> {
    if id.is_empty()
        || ["title", "description"]
            .iter()
            .any(|k| !s[k].is_null() && !s[k].is_string())
    {
        return None;
    }
    let title = s["title"].as_str().filter(|v| !v.is_empty()).unwrap_or(id);
    let mut f = json!({"id":id,"title":title,"description":s["description"],"required":required,"defaultValue":s["default"],"type":s["type"]});
    match s["type"].as_str()? {
        "string" if ["oneOf", "anyOf", "enum"].iter().any(|k| !s[k].is_null()) => {
            f["type"] = json!("select");
            f["options"] = Value::Array(options(s)?);
        }
        "string" => {
            if !s["format"].is_null()
                && !matches!(
                    s["format"].as_str(),
                    Some("email" | "uri" | "date" | "date-time")
                )
            {
                return None;
            }
            f["format"] = s["format"].clone();
            for key in ["minLength", "maxLength"] {
                if !s[key].is_null() && !s[key].is_u64() {
                    return None;
                }
                f[key] = s[key].clone();
            }
        }
        "array" => {
            f["type"] = json!("multi_select");
            f["options"] = Value::Array(options(&s["items"])?);
            for (key, out) in [("minItems", "minimum"), ("maxItems", "maximum")] {
                if !s[key].is_null() && !s[key].is_u64() {
                    return None;
                }
                f[out] = s[key].clone();
            }
        }
        "integer" | "number" => {
            for key in ["minimum", "maximum"] {
                if !s[key].is_null() && !s[key].is_number() {
                    return None;
                }
                f[key] = s[key].clone();
            }
        }
        "boolean" => (),
        _ => return None,
    }
    if !f["defaultValue"].is_null() && !matches_field(&f, &f["defaultValue"]) {
        return None;
    }
    if f["type"] == "multi_select" && f["defaultValue"].is_null() {
        f["defaultValue"] = json!([])
    }
    Some(f)
}

// 只投影界面协议允许的字段，正则仅在宿主校验，不把厂商扩展或凭据透传给前端。
pub(super) fn map(view: &mut Value, schema: &Value) -> Option<Patterns> {
    if !schema.is_object() || schema.get("type").is_some_and(|t| t != "object") {
        return None;
    }
    let empty = serde_json::Map::new();
    let properties = match schema.get("properties") {
        Some(v) => v.as_object()?,
        None => &empty,
    };
    if properties.len() > 128 {
        return None;
    }
    let mut required = BTreeSet::new();
    if !schema["required"].is_null() {
        for item in schema["required"].as_array()? {
            let key = item.as_str()?;
            if !properties.contains_key(key) || !required.insert(key) {
                return None;
            }
        }
    }
    for (key, out) in [("title", "formTitle"), ("description", "formDescription")] {
        if !schema[key].is_null() && !schema[key].as_str()?.is_empty() {
            view[out] = schema[key].clone()
        }
    }
    let mut fields = Vec::with_capacity(properties.len());
    let mut patterns = HashMap::new();
    for (key, s) in properties {
        fields.push(field(key, s, required.contains(key.as_str()))?);
        if !s["pattern"].is_null() {
            let pattern = s["pattern"].as_str()?;
            if pattern.encode_utf16().count() > 2048 {
                return None;
            }
            // 不支持的表达式直接拒绝，防止以忽略约束的方式接受答复。
            let regex = RegexBuilder::new(pattern)
                .size_limit(128 * 1024)
                .dfa_size_limit(64 * 1024)
                .build()
                .ok()?;
            patterns.insert(key.clone(), regex);
        }
    }
    view["fields"] = Value::Array(fields);
    Some(patterns)
}

fn matches_field(f: &Value, v: &Value) -> bool {
    let bounded = |n: f64| {
        f["minimum"].as_f64().is_none_or(|min| n >= min)
            && f["maximum"].as_f64().is_none_or(|max| n <= max)
    };
    let offered = |value: &Value| {
        f["options"]
            .as_array()
            .is_some_and(|options| options.iter().any(|o| o["value"] == *value))
    };
    match f["type"].as_str() {
        Some("boolean") => v.is_boolean(),
        Some("number" | "integer") => v
            .as_f64()
            .is_some_and(|n| bounded(n) && (f["type"] != "integer" || n.fract() == 0.0)),
        Some("select") => offered(v),
        Some("multi_select") => v.as_array().is_some_and(|a| {
            let mut unique = BTreeSet::new();
            bounded(a.len() as f64) && a.iter().all(|x| offered(x) && unique.insert(x.as_str()))
        }),
        Some("string") => v.as_str().is_some_and(|s| {
            let n = s.chars().count() as u64;
            if f["minLength"].as_u64().is_some_and(|min| n < min)
                || f["maxLength"].as_u64().is_some_and(|max| n > max)
            {
                return false;
            }
            match f["format"].as_str() {
                Some("email") => {
                    static EMAIL: LazyLock<Regex> =
                        LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").unwrap());
                    EMAIL.is_match(s)
                }
                Some("uri") => reqwest::Url::parse(s).is_ok(),
                Some("date") => s.len() == 10 && s.parse::<jiff::civil::Date>().is_ok(),
                Some("date-time") => s.parse::<jiff::Timestamp>().is_ok(),
                _ => true,
            }
        }),
        _ => false,
    }
}

pub(super) fn valid(view: &Value, patterns: &Patterns, content: &Value) -> bool {
    let (Some(fields), Some(values)) = (view["fields"].as_array(), content.as_object()) else {
        return false;
    };
    let mut matched = 0;
    for field in fields {
        let Some(key) = field["id"].as_str() else {
            return false;
        };
        if let Some(v) = values.get(key) {
            if !matches_field(field, v)
                || patterns
                    .get(key)
                    .is_some_and(|r| v.as_str().is_none_or(|s| !r.is_match(s)))
            {
                return false;
            }
            matched += 1;
        } else if field["required"] == true {
            return false;
        }
    }
    matched == values.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_fields_reject_invalid_values_and_unpublished_options() {
        let mut view = json!({});
        let patterns=map(&mut view,&json!({"properties":{
            "active":{"type":"boolean","default":true},
            "count":{"type":"integer","minimum":1,"maximum":5},
            "team":{"type":"string","enum":["a","b"],"enumNames":["Team A","Team B"]},
            "roles":{"type":"array","items":{"anyOf":[{"title":"Reader","const":"r"},{"title":"Writer","const":"w"}]},"minItems":1},
            "date":{"type":"string","format":"date"},
            "email":{"type":"string","format":"email"},
            "name":{"type":"string","maxLength":1}
        },"required":["active"]})).unwrap();
        let good = json!({"active":false,"count":2,"team":"a","roles":["r","w"],"date":"2024-02-29","email":"a@b.co","name":"🚀"});
        assert!(valid(&view, &patterns, &good));
        for (key, value) in [
            ("active", json!(0)),
            ("count", json!(1.5)),
            ("count", json!(6)),
            ("team", json!("Team A")),
            ("roles", json!(["r", "r"])),
            ("roles", json!([])),
            ("date", json!("2025-02-29")),
            ("email", json!("a@b")),
            ("name", json!("ab")),
        ] {
            let mut bad = good.clone();
            bad[key] = value;
            assert!(!valid(&view, &patterns, &bad), "{key}");
        }
    }

    #[test]
    fn invalid_forms_and_unsafe_urls_are_rejected() {
        for schema in [
            json!({"required":["unknown"]}),
            json!({"properties":null}),
            json!({"properties":{"a":{"type":"string","pattern":"["}}}),
            json!({"properties":{"a":{"type":"string","oneOf":[{"title":"A","const":"a"},{"title":"B","const":"a"}]}}}),
        ] {
            assert!(map(&mut json!({}), &schema).is_none());
        }
        assert!(safe_url("http://localhost:8080/").is_some());
        for url in [
            "javascript:alert(1)",
            "https:example.org/?next=http://example.org",
            "https://u:p@example.org",
            "https://ex\u{200b}ample.org",
            "https://example.org/a b",
            "https://example.org\\other",
        ] {
            assert!(safe_url(url).is_none())
        }
    }
}
