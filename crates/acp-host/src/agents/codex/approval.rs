//! 将 App Server 请求收窄到两端共用的审批协议。只允许回传已展示的选项和权限。
use super::*;
use items::id;

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.trim().is_empty())
}

fn optional(v: &Value) -> Option<&Value> {
    (v.is_null() || v.is_string()).then_some(v)
}

fn path(v: &Value) -> Option<Value> {
    let key = match v["type"].as_str()? {
        "path" => "path",
        "glob_pattern" => "pattern",
        "special" => "value",
        _ => return None,
    };
    only(v, &["type", key])?;
    Some(match v["type"].as_str()? {
        "path" => json!({"type":"path","value":text(&v["path"])?}),
        "glob_pattern" => json!({"type":"glob","value":text(&v["pattern"])?}),
        "special" => {
            let x = &v["value"];
            only(x, &["kind", "path", "subpath"])?;
            if !matches!(
                x["kind"].as_str()?,
                "root" | "minimal" | "project_roots" | "tmpdir" | "slash_tmp" | "unknown"
            ) {
                return None;
            }
            if x["kind"] == "unknown" {
                text(&x["path"])?;
            }
            json!({"type":"special","kind":x["kind"],"path":optional(&x["path"])?,"subpath":optional(&x["subpath"])?})
        }
        _ => return None,
    })
}

fn only(v: &Value, keys: &[&str]) -> Option<()> {
    v.as_object()?
        .keys()
        .all(|k| keys.contains(&k.as_str()))
        .then_some(())
}

fn profile(raw: &Value) -> Option<Value> {
    only(raw, &["fileSystem", "network"])?;
    let mut out = json!({"network":null,"fileSystem":null});
    let network = &raw["network"];
    if !network.is_null() {
        only(network, &["enabled"])?;
        out["network"] = json!({"enabled":network["enabled"].as_bool()?});
    }
    let fs = &raw["fileSystem"];
    if !fs.is_null() {
        only(fs, &["read", "write", "globScanMaxDepth", "entries"])?;
        for kind in ["read", "write"] {
            if !fs[kind].is_null() && !fs[kind].as_array()?.iter().all(|v| text(v).is_some()) {
                return None;
            }
        }
        if !fs["globScanMaxDepth"].is_null() {
            fs["globScanMaxDepth"].as_u64()?;
        }
        let mut entries = Vec::new();
        if !fs["entries"].is_null() {
            for e in fs["entries"].as_array()? {
                only(e, &["access", "path"])?;
                if !matches!(e["access"].as_str()?, "read" | "write" | "deny") {
                    return None;
                }
                entries.push(json!({"access":e["access"],"path":path(&e["path"])?}));
            }
        }
        out["fileSystem"] = json!({"entries":entries,"read":fs["read"],"write":fs["write"],"globScanMaxDepth":fs["globScanMaxDepth"]});
    }
    Some(out)
}

fn questions(raw: &Value) -> Option<Vec<Value>> {
    let list = raw.as_array()?;
    if !(1..=4).contains(&list.len()) {
        return None;
    }
    let mut ids = BTreeSet::new();
    list.iter()
        .map(|q| {
            let key = id(&q["id"]).ok()?;
            if !ids.insert(key) {
                return None;
            }
            let mut options = Vec::new();
            if !q["options"].is_null() {
                let mut labels = BTreeSet::new();
                for o in q["options"].as_array()? {
                    let label = text(&o["label"])?;
                    if !labels.insert(label) {
                        return None;
                    }
                    options.push(json!({"label":label,"description":o["description"].as_str()?}));
                }
            }
            let kind = if options.is_empty() {
                "short_text"
            } else {
                "choice"
            };
            Some(
                json!({"id":key,"header":text(&q["header"])?,"prompt":text(&q["question"])?,
        "type":kind,"options":options,"isOther":q["isOther"]==true,"isSecret":q["isSecret"]==true}),
            )
        })
        .collect()
}

fn decisions(raw: &Value) -> Option<(Vec<&'static str>, Value)> {
    // 执行策略修改会影响将来所有会话；不能降格解释为本次或本会话允许。
    if raw.is_null() {
        return Some((vec!["allow", "allow_for_session", "deny"], json!("decline")));
    }
    let choices = raw.as_array()?;
    let mut shown = Vec::new();
    for choice in choices {
        let value = match choice.as_str() {
            Some("accept") => "allow",
            Some("acceptForSession") => "allow_for_session",
            Some("decline" | "cancel") => "deny",
            _ => continue,
        };
        if !shown.contains(&value) {
            shown.push(value)
        }
    }
    if !shown.contains(&"deny") {
        return None;
    }
    let decline = if choices.iter().any(|x| x == "decline") {
        "decline"
    } else {
        "cancel"
    };
    Some((shown, json!(decline)))
}

pub(in crate::agents) fn build(method: &str, p: &Value) -> Option<(Value, Interaction)> {
    if method == "mcpServer/elicitation/request" {
        let mut form = p.clone();
        if matches!(form["mode"].as_str(), Some("openai/form" | "openaiForm")) {
            form["mode"] = json!("form");
        }
        return Some((
            form,
            Interaction::Form(id(&p["serverName"]).ok()?.to_owned()),
        ));
    }
    let item = id(&p["itemId"]).ok()?;
    let reason = optional(&p["reason"])?;
    let (mut view, original) = match method {
        "item/commandExecution/requestApproval" => {
            let (choices, deny) = decisions(&p["availableDecisions"])?;
            let kind = match p["kind"].as_str() {
                Some("writeStdin") => "write_stdin",
                Some("command") => "command",
                _ if p["kind"].is_null() => "command",
                _ => return None,
            };
            let network = &p["networkApprovalContext"];
            let access = if network.is_null() {
                Value::Null
            } else {
                if !matches!(
                    network["protocol"].as_str()?,
                    "http" | "https" | "socks5Tcp" | "socks5Udp"
                ) {
                    return None;
                }
                json!({"protocol":network["protocol"],"host":text(&network["host"])?})
            };
            let extra = if p["additionalPermissions"].is_null() {
                Value::Null
            } else {
                profile(&p["additionalPermissions"])?
            };
            if access.is_null() && text(&p["command"]).is_none() {
                return None;
            }
            (
                json!({"type":"command_approval","command":optional(&p["command"])?,"cwd":optional(&p["cwd"])?,"kind":kind,"networkAccess":access,"additionalPermissions":extra,"reason":reason,"availableDecisions":choices}),
                deny,
            )
        }
        "item/fileChange/requestApproval" => {
            let (choices, deny) = decisions(&Value::Null)?;
            (
                json!({"type":"file_change_approval","grantRoot":optional(&p["grantRoot"])?,"reason":reason,"availableDecisions":choices}),
                deny,
            )
        }
        "item/permissions/requestApproval" => {
            let raw = &p["permissions"];
            (
                json!({"type":"permissions_approval","cwd":text(&p["cwd"])?,"environmentId":optional(&p["environmentId"])?,"reason":reason,"permissions":profile(raw)?}),
                raw.clone(),
            )
        }
        "item/tool/requestUserInput" => (
            json!({"type":"user_input","questions":questions(&p["questions"])?}),
            Value::Null,
        ),
        _ => return None,
    };
    view["itemId"] = json!(format!("acp:tool:{item}"));
    Some((view, Interaction::Codex(original)))
}

pub(in crate::agents) fn answer(view: &Value, original: &Value, r: &Value) -> Option<Value> {
    let count = r.as_object()?.len();
    match view["type"].as_str()? {
        "mcp_elicitation" if count == 2 && view["codexAsyncQuestion"] == true => {
            super::questions::answer(original, r)
        }
        "command_approval" | "file_change_approval" if count == 1 => {
            let action = &r["decision"];
            if !view["availableDecisions"].as_array()?.contains(action) {
                return None;
            }
            let chosen = match action.as_str()? {
                "allow" => "accept",
                "allow_for_session" => "acceptForSession",
                "deny" => original.as_str()?,
                _ => return None,
            };
            Some(json!({"decision":chosen}))
        }
        "permissions_approval" if count == 2 => {
            let scope = r["scope"].as_str()?;
            if !matches!(scope, "turn" | "session") {
                return None;
            }
            let mut granted = json!({});
            for category in r["grantedPermissions"].as_array()? {
                let key = match category.as_str()? {
                    "file_system" => "fileSystem",
                    "network" => "network",
                    _ => return None,
                };
                if !granted[key].is_null() || original[key].is_null() {
                    return None;
                }
                granted[key] = original[key].clone();
            }
            Some(json!({"scope":scope,"permissions":granted}))
        }
        "user_input" if count == 1 => {
            let supplied = r["answers"].as_object()?;
            let list = view["questions"].as_array()?;
            if supplied.len() != list.len() {
                return None;
            }
            let mut answers = json!({});
            for q in list {
                let key = q["id"].as_str()?;
                let [v] = supplied.get(key)?.as_array()?.as_slice() else {
                    return None;
                };
                text(v)?;
                if q["type"] == "choice"
                    && q["isOther"] != true
                    && !q["options"].as_array()?.iter().any(|o| o["label"] == *v)
                {
                    return None;
                }
                answers[key] = json!({"answers":[v]});
            }
            Some(json!({"answers":answers}))
        }
        _ => None,
    }
}
