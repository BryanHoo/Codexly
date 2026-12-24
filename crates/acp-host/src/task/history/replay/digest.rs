use super::*;

// JS 先枚举数组下标键，其余键按插入顺序。前导零和 2^32-1 均属于普通字符串键。
fn index(key: &str) -> u32 {
    if key.starts_with('+') || (key.len() > 1 && key.starts_with('0')) {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

fn append(value: &Value, out: &mut Vec<u8>) -> Option<()> {
    match value {
        Value::Object(map) => {
            out.push(b'{');
            let mut fields: Vec<_> = map.iter().collect();
            fields.sort_by_key(|(key, _)| index(key));
            for (i, (key, v)) in fields.into_iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                serde_json::to_writer(&mut *out, key).ok()?;
                out.push(b':');
                append(v, out)?;
            }
            out.push(b'}');
        }
        Value::Array(values) => {
            out.push(b'[');
            for (i, v) in values.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                append(v, out)?;
            }
            out.push(b']');
        }
        Value::Number(n) => {
            // JSON.parse 只使用双精度数。JSON.stringify 对负零及科学记数法有不同的输出边界。
            let f = n.as_f64()?;
            if f == 0.0 {
                out.push(b'0');
            } else if (1e-6..1e21).contains(&f.abs()) {
                out.extend_from_slice(f.to_string().as_bytes());
            } else {
                let raw = format!("{f:e}");
                let (digits, exponent) = raw.split_once('e')?;
                out.extend_from_slice(digits.as_bytes());
                out.push(b'e');
                if !exponent.starts_with('-') {
                    out.push(b'+');
                }
                out.extend_from_slice(exponent.as_bytes());
            }
        }
        _ => serde_json::to_writer(out, value).ok()?,
    }
    Some(())
}

pub(super) fn encode(value: &Value) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    append(value, &mut bytes)?;
    Some(bytes)
}

pub(in crate::task::history) fn digest(value: &Value) -> Option<String> {
    Some(encode_lower_hex(Sha256::digest(encode(value)?)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_js_digest_matches_node_stringify() {
        let input = json!({"type":"tool","input":{"z":[1.0,-0.0,0.000001,0.0000001,1e20,1e21,0.125,null,"中文🙂\n"],"20":true,"03":"x","2":0,"a":"end"}});
        assert_eq!(
            digest(&input).unwrap(),
            "49da66bfe12a40af3504e524f9f7e4f16c3ce510d20d16129b0148c4ed073ac7"
        );
    }
}
