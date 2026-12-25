// 旧 Web 设置接口使用 TypeBox 的封闭对象契约，缺少必填字段、显式 null 和未知字段分别处理。
use serde_json::Value;
use std::collections::HashSet;

fn text(v: &Value, min: usize, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| (min..=max).contains(&s.encode_utf16().take(max + 1).count()))
}

fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty())
}

fn size(v: &Value, n: usize) -> bool {
    v.as_object().is_some_and(|m| m.len() == n)
}

fn window(v: &Value, min: u64, max: u64) -> bool {
    v.is_null()
        || v.as_f64()
            .is_some_and(|n| n.fract() == 0. && n >= min as f64 && n <= max as f64)
}

fn permission(v: &Value) -> bool {
    matches!(
        v.as_str(),
        Some("default" | "auto" | "acceptEdits" | "plan" | "dontAsk" | "bypassPermissions")
    )
}

fn claude(p: &Value) -> bool {
    let Some(fields) = p.as_object() else {
        return false;
    };
    let required = [
        "model",
        "reasoningEffort",
        "permissionMode",
        "instructions",
        "loadProjectSettings",
        "allowedTools",
        "disallowedTools",
    ];
    required.iter().all(|key| fields.contains_key(*key))
        && fields.iter().all(|(key, v)| match key.as_str() {
            "model" => text(v, 1, 256),
            "reasoningEffort" => matches!(
                v.as_str(),
                Some("" | "low" | "medium" | "high" | "xhigh" | "max")
            ),
            "permissionMode" => permission(v),
            "instructions" => text(v, 0, 32000),
            "loadProjectSettings" => v.is_boolean(),
            "allowedTools" | "disallowedTools" => v.as_array().is_some_and(|tools| {
                let mut seen = HashSet::new();
                tools.len() <= 128
                    && tools
                        .iter()
                        .all(|t| text(t, 1, 256) && seen.insert(t.as_str()))
            }),
            "modelAliases" => {
                size(v, 3)
                    && ["opus", "sonnet", "haiku"]
                        .iter()
                        .all(|k| text(&v[*k], 0, 256))
            }
            "environmentOverrides" => v
                .as_array()
                .is_some_and(|a| a.len() <= 32 && a.iter().all(|s| text(s, 0, 128))),
            "modelContextWindow" => window(v, 1, 9_007_199_254_740_991),
            "autoCompactWindow" => window(v, 100000, 1000000),
            _ => false,
        })
}

fn approval(v: &Value, global: bool) -> bool {
    match v.as_str() {
        Some("on-request" | "never") => true,
        Some("untrusted") => !global,
        Some(_) => false,
        None => {
            let config = &v["granular"];
            size(v, 1)
                && size(config, 5)
                && [
                    "mcp_elicitations",
                    "request_permissions",
                    "rules",
                    "sandbox_approval",
                    "skill_approval",
                ]
                .iter()
                .all(|k| config[*k].is_boolean())
        }
    }
}

fn global_settings(v: &Value) -> bool {
    let pet = &v["pet"];
    let selected = &pet["selectedPetId"];
    let open = &v["defaultOpenAppId"];
    v.get("modelContextWindow")
        .is_some_and(|n| window(n, 1, 9_007_199_254_740_991))
        && nonempty(&v["defaultModel"])
        && text(&v["commitMessagePrompt"], 0, 4000)
        && v.get("defaultOpenAppId").is_some()
        && open != "iterm2"
        && codexly_service::local_catalog::application_preferences::valid_open_app(open)
        && v["fastMode"].is_boolean()
        && matches!(v["followUpBehavior"].as_str(), Some("queue" | "steer"))
        && size(pet, 2)
        && pet.get("selectedPetId").is_some()
        && match pet["enabled"].as_bool() {
            Some(true) => nonempty(selected),
            Some(false) => selected.is_null() || selected.is_string(),
            None => false,
        }
}

fn settings(method: &str, v: &Value) -> bool {
    let Some(fields) = v.as_object() else {
        return false;
    };
    let global = method == "validate.global";
    if !approval(&v["approvalPolicy"], global)
        || !matches!(
            v["approvalsReviewer"].as_str(),
            Some("user" | "auto_review")
        )
        || !nonempty(&v["model"])
        || !v["reasoningEffort"].is_string()
        || !matches!(
            v["sandboxMode"].as_str(),
            Some("read-only" | "workspace-write" | "danger-full-access")
        )
        || (global && !global_settings(v))
        || (method == "validate.project" && !v["fastMode"].is_boolean())
    {
        return false;
    }
    // 回合开关只接受显式 true，不能通过保存任务设置把临时权限或模式带到后续回合。
    fields.iter().all(|(key, value)| match key.as_str() {
        "approvalPolicy" | "approvalsReviewer" | "model" | "reasoningEffort" | "sandboxMode" => {
            true
        }
        "modelContextWindow"
        | "defaultModel"
        | "commitMessagePrompt"
        | "defaultOpenAppId"
        | "followUpBehavior"
        | "pet" => global,
        "defaultAgent" => global && matches!(value.as_str(), Some("codex" | "claude")),
        "taskTitlePrompt" | "promptOptimizationPrompt" => global && text(value, 0, 4000),
        "fastMode" if global || method == "validate.project" => true,
        "engineOptions" => {
            matches!(method, "validate.task" | "validate.turn")
                && size(value, 2)
                && value["engine"] == "claude"
                && permission(&value["permissionMode"])
        }
        "fastMode" | "goalMode" => method == "validate.turn" && value == true,
        "collaborationMode" => method == "validate.turn" && value == "plan",
        _ => false,
    })
}

fn prompt(input: &Value) -> bool {
    let (Some(files), Some(skills)) = (input["attachments"].as_array(), input["skills"].as_array())
    else {
        return false;
    };
    size(input, 4)
        && input["type"] == "prompt"
        && text(&input["text"], 0, 100000)
        && (nonempty(&input["text"]) || !files.is_empty() || !skills.is_empty())
        && files.iter().all(|f| size(f, 1) && nonempty(&f["id"]))
        && skills
            .iter()
            .all(|s| size(s, 2) && nonempty(&s["id"]) && nonempty(&s["name"]))
}

pub(super) fn check(method: &str, p: &Value) -> bool {
    match method {
        "validate.claude" => claude(p),
        "validate.turn" => size(p, 2) && prompt(&p["input"]) && settings(method, &p["options"]),
        "validate.global" | "validate.project" | "validate.task" => settings(method, p),
        _ => false,
    }
}
