//! 直接读取原生目录。草稿在内存中联动，只有绑定任务才向线程提交设置。
use super::*;
use codex::Client;

pub(super) struct Models(Vec<Value>);

fn text(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 16384 && !s.contains('\0'))
}

fn select(id: &str, name: &str, category: &str, current: &str, items: Vec<Value>) -> Value {
    json!({"id":id,"type":"select","name":name,"category":category,"currentValue":current,"options":items})
}

// 模型和权限目录都允许分页。限制响应总量，同时拒绝重复游标。
async fn list(client: &Client, method: &str, mut params: Value) -> Result<Vec<Value>> {
    let mut seen = BTreeSet::new();
    let mut items = Vec::new();
    let mut budget = 4 * 1024 * 1024usize;
    loop {
        let mut page = client.request(method, params.clone()).await?;
        budget = budget
            .checked_sub(serde_json::to_vec(&page).map_err(|_| FAILED)?.len())
            .ok_or(FAILED)?;
        items.append(page["data"].as_array_mut().ok_or(FAILED)?);
        if page["nextCursor"].is_null() {
            return Ok(items);
        }
        let next = text(&page["nextCursor"]).ok_or(FAILED)?;
        if seen.len() >= 128 || !seen.insert(next.to_string()) {
            return Err(FAILED);
        }
        params["cursor"] = json!(next);
    }
}

impl Models {
    fn options(&self, selected: Option<&str>) -> Result<Vec<Value>> {
        let mut values = Vec::new();
        let mut seen = BTreeSet::new();
        let mut default = None;
        for model in &self.0 {
            let id = text(&model["id"]).ok_or(FAILED)?;
            if !seen.insert(id) {
                return Err(FAILED);
            }
            if model["isDefault"] == true {
                default = Some(id)
            }
            values.push(json!({"value":id,"name":text(&model["displayName"]).unwrap_or(id),"description":text(&model["description"])}));
        }
        let current = selected
            .or(default)
            .or_else(|| text(&self.0.first()?["id"]))
            .ok_or(FAILED)?;
        // 自定义网关可能只在配置中指定模型，不能擅自切换到目录推荐的官方模型。
        if !seen.contains(current) {
            values.insert(0, json!({"value":current,"name":current}));
        }
        Ok(vec![select("model", "Model", "model", current, values)])
    }

    pub(super) fn dependent(
        &self,
        options: &mut Vec<Value>,
        effort: &Value,
        tier: &Value,
    ) -> Result<()> {
        options.retain(|v| v["id"] != "reasoning_effort" && v["id"] != "fast-mode");
        let current = &model_option(options).ok_or(FAILED)?["currentValue"];
        let Some(model) = self.0.iter().find(|m| m["id"] == *current) else {
            return Ok(());
        };
        let mut values = Vec::new();
        let mut levels = BTreeSet::new();
        for item in model["supportedReasoningEfforts"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let id = text(&item["reasoningEffort"]).ok_or(FAILED)?;
            if !levels.insert(id) {
                return Err(FAILED);
            }
            values.push(json!({"value":id,"name":id,"description":text(&item["description"])}));
        }
        if !values.is_empty() {
            let selected = text(effort)
                .filter(|id| levels.contains(id))
                .or_else(|| text(&model["defaultReasoningEffort"]).filter(|id| levels.contains(id)))
                .or_else(|| text(&values[0]["value"]))
                .ok_or(FAILED)?
                .to_owned();
            options.push(select(
                "reasoning_effort",
                "Reasoning effort",
                "thought_level",
                &selected,
                values,
            ));
        }
        let mut speeds = vec![json!({"value":"off","name":"Standard"})];
        let has = |id: &str| {
            model["serviceTiers"]
                .as_array()
                .is_some_and(|tiers| tiers.iter().any(|item| item["id"] == id))
        };
        if has("priority")
            || has("fast")
            || model["additionalSpeedTiers"]
                .as_array()
                .is_some_and(|v| v.iter().any(|s| s == "fast"))
        {
            speeds.push(json!({"value":"fast","name":"Fast"}));
        }
        if has("ultrafast") {
            speeds.push(json!({"value":"ultrafast","name":"Ultrafast"}));
        }
        if speeds.len() > 1 {
            let tier = if tier == "priority" {
                "fast"
            } else {
                tier.as_str().unwrap_or("off")
            };
            let current = if speeds.iter().any(|s| s["value"] == tier) {
                tier
            } else {
                "off"
            };
            options.push(select("fast-mode", "Speed", "speed", current, speeds));
        }
        Ok(())
    }
}

fn modes(profiles: &[Value], requirements: &Value, config: &Value) -> Result<Value> {
    let allows = |field: &str, value: &str| {
        requirements[field].is_null()
            || requirements[field]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == value))
    };
    let mut values = Vec::new();
    for (id, name, profile, sandbox, reviewer, approval) in [
        (
            "read-only",
            "Read-only",
            ":read-only",
            "read-only",
            "user",
            "on-request",
        ),
        (
            "workspace-write",
            "Workspace access",
            ":workspace",
            "workspace-write",
            "user",
            "on-request",
        ),
        (
            "agent",
            "Auto review",
            ":workspace",
            "workspace-write",
            "auto_review",
            "on-request",
        ),
        (
            "agent-full-access",
            "Full access",
            ":danger-full-access",
            "danger-full-access",
            "user",
            "never",
        ),
    ] {
        if allows("allowedSandboxModes", sandbox)
            && allows("allowedApprovalsReviewers", reviewer)
            && allows("allowedApprovalPolicies", approval)
            && profiles
                .iter()
                .any(|p| p["id"] == profile && p["allowed"] == true)
        {
            values.push(json!({"value":id,"name":name}));
        }
    }
    for item in profiles.iter().filter(|p| p["allowed"] == true) {
        let id = text(&item["id"]).ok_or(FAILED)?;
        if !id.starts_with(':') {
            values.push(json!({"value":format!("permission-profile:{id}"),"name":id,"description":text(&item["description"])}));
        }
    }
    let custom = text(&config["default_permissions"])
        .filter(|s| !s.starts_with(':'))
        .map(|s| format!("permission-profile:{s}"));
    let current = custom.as_deref().unwrap_or_else(|| {
        match text(&config["default_permissions"]).or_else(|| text(&config["sandbox_mode"])) {
            Some(":danger-full-access" | "danger-full-access") => "agent-full-access",
            Some(":workspace" | "workspace-write")
                if config["approvals_reviewer"] == "auto_review" =>
            {
                "agent"
            }
            Some(":workspace" | "workspace-write") => "workspace-write",
            _ => "read-only",
        }
    });
    let valid = |id: &str| values.iter().any(|v| v["value"] == id);
    // 受管策略可能移除某个预设。不能把不可用的模式自动升级到完全访问。
    let selected = [current, "read-only", "workspace-write", "agent"]
        .into_iter()
        .find(|v| valid(v))
        .ok_or(FAILED)?;
    Ok(select("mode", "Mode", "mode", selected, values))
}

pub(in crate::agents) async fn open(client: &Client, cwd: &Path) -> Result<Session<'static>> {
    let (mut config, requirements, profiles, collaboration) = tokio::try_join!(
        client.request(
            "config/read",
            json!({"cwd":cwd,"includeLayers":false,"excludeOrigins":true})
        ),
        client.request("configRequirements/read", Value::Null),
        list(
            client,
            "permissionProfile/list",
            json!({"cwd":cwd,"limit":100})
        ),
        client.request("collaborationMode/list", json!({})),
    )?;
    let config = config["config"].take();
    if !config.is_object() {
        return Err(FAILED);
    }
    let models = Models(
        list(
            client,
            "model/list",
            json!({"modelProvider":config["model_provider"],"limit":100}),
        )
        .await?,
    );
    let mut options = models.options(text(&config["model"]))?;
    options.push(modes(&profiles, &requirements["requirements"], &config)?);
    let mut modes = Vec::new();
    for id in ["default", "plan"] {
        if let Some(item) = collaboration["data"]
            .as_array()
            .ok_or(FAILED)?
            .iter()
            .find(|i| i["mode"] == id)
        {
            modes.push(json!({"value":id,"name":text(&item["name"]).unwrap_or(id)}));
        }
    }
    if modes.first().is_some_and(|m| m["value"] == "default") {
        options.push(select(
            "collaboration_mode",
            "Collaboration mode",
            "collaboration_mode",
            "default",
            modes,
        ));
    }
    models.dependent(
        &mut options,
        &config["model_reasoning_effort"],
        &config["service_tier"],
    )?;
    validate_ids(&options)?;
    Ok(Session {
        endpoint: Endpoint::Codex(models),
        options,
        modes: false,
        approval: None,
        refresh_model: false,
        pending: None,
    })
}

pub(in crate::agents) async fn commands(client: &Client, cwd: &Path) -> Value {
    let Ok(Ok(response)) = timeout(
        Duration::from_secs(5),
        client.request("skills/list", json!({"cwds":[cwd]})),
    )
    .await
    else {
        return json!([]);
    };
    let mut seen = BTreeSet::new();
    let mut commands = Vec::new();
    for entry in response["data"].as_array().into_iter().flatten() {
        if entry["cwd"].as_str().map(Path::new) != Some(cwd) {
            continue;
        }
        for skill in entry["skills"].as_array().into_iter().flatten() {
            if skill["enabled"] == true
                && let Some(name) = text(&skill["name"])
                && seen.insert(name)
            {
                commands.push(
                    json!({"name":name,"description":text(&skill["description"]).unwrap_or(name)}),
                );
            }
        }
    }
    preview::project_commands(&Value::Array(commands)).unwrap_or_else(|| json!([]))
}

pub(in crate::agents) async fn run(
    client: &Client,
    req: Request<'_>,
    saved: &Value,
) -> Result<Value> {
    let cwd = req.cwd;
    let include = req.params["includeCommands"] == true;
    let mut page = open(client, cwd).await?.configure(req, saved).await?;
    if include {
        page["availableCommands"] = commands(client, cwd).await;
    }
    Ok(page)
}
