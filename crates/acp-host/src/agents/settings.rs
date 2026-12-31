use super::*;
use agent_client_protocol::{
    Agent, UntypedMessage,
    v1::{
        ConnectionTo,
        schema::{
            CancelNotification, LoadSessionRequest, NewSessionRequest, NewSessionResponse,
            PromptRequest, PromptResponse, ResumeSessionRequest, SessionCapabilities,
            SessionConfigOption, SessionConfigOptionValue, SessionId, SessionModeState,
            SessionOptionsRequest, SetSessionConfigOptionRequest, SetSessionModeRequest,
            StopReason,
        },
    },
};
use codexly_service::acp_records::{self, INITIALIZATION_LIMIT};
use tokio::time::{Duration, timeout};

const MODE: &str = "_codexly_v1_mode";
const APPROVAL: &str = "_codexly_antigravity_approval";

pub(super) struct Request<'a> {
    pub generation: Option<connection::generation::Job>,
    pub host: &'a Host,
    pub cwd: &'a Path,
    pub method: &'a str,
    pub params: &'a Value,
    pub patch: &'a mut Option<Value>,
    pub commands: Option<preview::Commands>,
    pub native_model: Option<String>,
    pub refresh_model: bool,
}

impl<'a> Request<'a> {
    pub(super) fn preview(
        host: &'a Host,
        cwd: &'a Path,
        params: &'a Value,
        patch: &'a mut Option<Value>,
        commands: Option<preview::Commands>,
    ) -> Self {
        Self {
            method: "settings.preview",
            params,
            commands,
            ..Self::inspect(host, cwd, patch)
        }
    }

    pub(super) fn inspect(host: &'a Host, cwd: &'a Path, patch: &'a mut Option<Value>) -> Self {
        Self {
            host,
            cwd,
            generation: None,
            method: "settings.snapshot.refresh",
            params: &Value::Null,
            patch,
            commands: None,
            native_model: None,
            refresh_model: false,
        }
    }
}

pub(super) fn change_values(change: &Value) -> Result<Value> {
    let id = change["configId"].as_str().ok_or(FAILED)?;
    Ok(json!({(id):change["value"]}))
}

pub(crate) use codexly_service::acp_task_management::valid_config_change as valid_change;

pub(super) fn validate(method: &str, p: &Value) -> Result<bool> {
    let valid = match method {
        "agent.models" | "settings.read" => true,
        "settings.preview" => {
            providers::values(&p["values"])
                && p.as_object().is_some_and(|m| {
                    m.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "engine" | "values" | "change" | "includeCommands"
                        )
                    })
                })
                && p.get("includeCommands").is_none_or(Value::is_boolean)
                && match p.get("change") {
                    None => true,
                    Some(change) => {
                        change.as_object().is_some_and(|m| m.len() == 2) && valid_change(change)
                    }
                }
        }
        "settings.write" => providers::values(&p["values"]),
        "agent.legacyDefaults" => p["changes"].is_object(),
        "settings.config.write" => valid_change(p),
        _ => return Ok(false),
    };
    valid.then_some(true).ok_or(FAILED)
}

fn choices(option: &Value) -> impl Iterator<Item = &Value> {
    option["options"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|item| {
            item["options"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(item))
        })
}

fn accepts(option: &Value, value: &Value) -> bool {
    if option["type"] == "boolean" {
        value.is_boolean()
    } else {
        value.is_string() && choices(option).any(|item| item["value"] == *value)
    }
}

fn is_model(option: &Value) -> bool {
    option["type"] == "select" && (option["category"] == "model" || option["id"] == "model")
}

fn model_option(options: &[Value]) -> Option<&Value> {
    options.iter().find(|o| is_model(o))
}

pub(crate) fn missing_prompt_model(
    engine: &Value,
    options: &Value,
    overrides: [Option<&Value>; 2],
) -> bool {
    // CodeFree O 在原连接内刷新模型，普通 ACP 只能在提交前重新读取会话目录。
    let Some(option) = options.as_array().and_then(|items| model_option(items)) else {
        return false;
    };
    let Some(id) = option["id"].as_str() else {
        return false;
    };
    engine != codefree::ENGINE
        && overrides
            .into_iter()
            .flatten()
            .find_map(|v| v.get(id))
            .is_some_and(|v| v.is_string() && !accepts(option, v))
}

fn models(options: &[Value]) -> Result<Value> {
    let mut data = Vec::new();
    if let Some(model) = model_option(options) {
        let effort = options
            .iter()
            .find(|o| o["type"] == "select" && o["category"] == "thought_level");
        let mut ids = BTreeSet::new();
        for item in choices(model) {
            // 同一模型只能出现一次，避免歧义和重复展开整套推理档位。
            if !ids.insert(item["value"].as_str().ok_or(FAILED)?) {
                return Err(FAILED);
            }
            let current = item["value"] == model["currentValue"];
            // 推理档位仅描述当前模型，不能把这组能力推断到其他模型。
            let level = effort.filter(|_| current);
            let levels: Vec<_> = level
                .into_iter()
                .flat_map(choices)
                .map(|v| {
                    let description = v["description"].as_str().or_else(|| v["name"].as_str());
                    json!({"id":v["value"],"description":description})
                })
                .collect();
            data.push(json!({"id":item["value"],"displayName":item["name"],
                "description":item["description"].as_str().unwrap_or_default(),"isDefault":current,
                "defaultReasoningEffort":level.and_then(|o|o["currentValue"].as_str()).unwrap_or_default(),
                "supportedReasoningEfforts":levels}));
        }
    }
    Ok(json!({"data":data,"nextCursor":null}))
}

fn migrate(source: &Value, options: &[Value]) -> Value {
    let legacy = if source["format"] == "acp-settings-migration"
        && source["version"] == 1
        && source["legacy"].is_object()
        && source["unmapped"].is_array()
    {
        &source["legacy"]
    } else {
        source
    };
    let by_id: HashMap<_, _> = options
        .iter()
        .filter_map(|o| Some((o["id"].as_str()?, o)))
        .collect();
    let mut values = json!({});
    let mut unmapped = Vec::new();
    for (key, value) in legacy.as_object().into_iter().flatten() {
        let category = match key.as_str() {
            "model" => Some("model"),
            "reasoningEffort" => Some("thought_level"),
            _ => None,
        };
        // 旧权限必须精确匹配，不能把未知枚举映射为更宽松的策略。
        let target = by_id
            .get(key.as_str())
            .copied()
            .or_else(|| category.and_then(|c| options.iter().find(|o| o["category"] == c)));
        if let Some(option) = target.filter(|o| accepts(o, value))
            && let Some(id) = option["id"].as_str()
            && values.get(id).is_none_or(|old| old == value)
        {
            values[id] = value.clone();
        } else {
            unmapped.push(key);
        }
    }
    json!({"format":"acp-settings-migration","version":1,"legacy":legacy,"values":values,"unmapped":unmapped})
}

pub(super) mod app_server;

enum Endpoint<'a> {
    Acp(&'a ConnectionTo<Agent>, SessionId),
    Codex(app_server::Models),
}

pub(super) struct Session<'a> {
    endpoint: Endpoint<'a>,
    pub(super) options: Vec<Value>,
    modes: bool,
    approval: Option<Value>,
    refresh_model: bool,
    pending: Option<PendingConfig>,
}

pub(super) type PendingConfig = std::sync::Arc<std::sync::Mutex<Option<ConfigUpdate>>>;

// 注册回调后请求由 SDK 持有，调用方超时或取消时仍要撤销写入。已响应的请求自动解除取消。
struct CancelWrite(agent_client_protocol::RequestCancellationHandle);

impl Drop for CancelWrite {
    fn drop(&mut self) {
        let _ = self.0.cancel();
    }
}

pub(super) enum ConfigUpdate {
    Options(Result<Vec<Value>>),
    Mode(Value),
}

fn validate_ids(options: &[Value]) -> Result<()> {
    let mut ids = BTreeSet::new();
    if options.iter().any(|o| {
        o["id"]
            .as_str()
            .is_none_or(|id| id.is_empty() || id.encode_utf16().count() > 256 || !ids.insert(id))
    }) {
        return Err(FAILED);
    }
    Ok(())
}

impl ConfigUpdate {
    // 在协议边界只解码一次。空闲公告也要按会话的规则校验，错误仍交给下一次读取处理。
    pub(super) fn options(value: &Value, observer: Option<&mut snapshot::Observer>) -> Self {
        // 与 SDK 的初始化响应一样逐项跳过无法识别的控件，仍拒绝错误的容器和重复 ID。
        let result = value.as_array().ok_or(FAILED).map(|items| {
            items
                .iter()
                .filter_map(|item| serde_json::from_value::<SessionConfigOption>(item.clone()).ok())
                .map(|option| json!(option))
                .collect::<Vec<_>>()
        });
        if let (Some(observer), Ok(options)) = (observer, &result)
            && validate_ids(options).is_ok()
        {
            observer.observe(options, false);
        }
        Self::Options(result)
    }
}

fn initial_options(
    config_options: Option<Vec<SessionConfigOption>>,
    mode_state: Option<SessionModeState>,
) -> Vec<Value> {
    if let Some(options) = config_options {
        options.into_iter().map(|o| json!(o)).collect()
    } else if let Some(state) = mode_state {
        let choices: Vec<_> = state
            .available_modes
            .into_iter()
            .map(|m| {
                let mut item = json!(m);
                item["value"] = item
                    .as_object_mut()
                    .and_then(|o| o.remove("id"))
                    .unwrap_or_default();
                item
            })
            .collect();
        vec![
            json!({"id":MODE,"category":"mode","name":"Mode","type":"select","currentValue":state.current_mode_id,"options":choices}),
        ]
    } else {
        vec![]
    }
}

fn checked_options(mut options: Vec<Value>, approval: Option<&Value>) -> Result<Vec<Value>> {
    if let Some(value) = approval {
        options.retain(|o| o["id"] != APPROVAL);
        options.push(json!({"id":APPROVAL,"category":"permission","name":"Approval policy","type":"select","currentValue":value,
                "options":[{"value":"ask","name":"Ask every time"},{"value":"never","name":"No approval required"}]}));
    }
    validate_ids(&options)?;
    Ok(options)
}

fn preview_page(options: Vec<Value>) -> Result<Value> {
    let values = options
        .iter()
        .map(|o| {
            Ok((
                o["id"].as_str().ok_or(FAILED)?.to_owned(),
                o["currentValue"].clone(),
            ))
        })
        .collect::<Result<serde_json::Map<_, _>>>()?;
    let mut page = json!({"values":values});
    page["configOptions"] = Value::Array(options);
    Ok(page)
}

fn defaults_page(
    options: Vec<Value>,
    defaults: &Value,
    invalid: Vec<String>,
    migration: Option<&Value>,
    retained: &Value,
) -> Result<Value> {
    let mut unmapped: Vec<_> = migration
        .and_then(|m| m["unmapped"].as_array())
        .cloned()
        .unwrap_or_default();
    let seen: BTreeSet<_> = unmapped
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    unmapped.extend(
        retained
            .as_object()
            .ok_or(FAILED)?
            .keys()
            .filter(|key| !seen.contains(*key))
            .map(|k| json!(k)),
    );
    let mut page = json!({"defaults":defaults,"unmappedLegacy":unmapped,"invalidDefaults":invalid});
    page["configOptions"] = Value::Array(options);
    Ok(page)
}

impl<'a> Session<'a> {
    pub(super) fn open(
        cx: &'a ConnectionTo<Agent>,
        id: SessionId,
        config_options: Option<Vec<SessionConfigOption>>,
        mode_state: Option<SessionModeState>,
        refresh_model: bool,
        agy: bool,
        pending: Option<PendingConfig>,
    ) -> Result<Self> {
        let modes = config_options.is_none() && mode_state.is_some();
        let options = initial_options(config_options, mode_state);
        let mut state = Self {
            endpoint: Endpoint::Acp(cx, id),
            options: vec![],
            modes,
            refresh_model,
            pending,
            approval: agy.then(|| json!("ask")),
        };
        state.publish(options)?;
        // new、resume 和 fork 响应前的公告属于初始状态，必须先于任务配置应用。
        state.apply_pending()?;
        Ok(state)
    }

    fn acp(&self) -> Result<(&'a ConnectionTo<Agent>, &SessionId)> {
        match &self.endpoint {
            Endpoint::Acp(cx, id) => Ok((cx, id)),
            Endpoint::Codex(_) => Err(FAILED),
        }
    }

    fn publish(&mut self, options: Vec<Value>) -> Result<()> {
        self.options = checked_options(options, self.approval.as_ref())?;
        Ok(())
    }

    async fn publish_state(&mut self, updates: &connection::live::SharedUpdates) -> Result<()> {
        self.apply_pending()?;
        let (tx, state) = {
            let latest = updates.lock().map_err(|_| FAILED)?;
            // 快照超过广播上限时仍须交付回合结果，显式读取继续按原契约报错。
            let Ok(state) = latest.snapshot(Value::Array(self.options.clone())) else {
                return Ok(());
            };
            (latest.events.clone().ok_or(FAILED)?, state)
        };
        tx.send(connection::live::SessionEvent::State(state))
            .await
            .map_err(|_| FAILED)
    }

    fn apply_pending(&mut self) -> Result<()> {
        let Some(pending) = &self.pending else {
            return Ok(());
        };
        let Some(update) = pending.lock().map_err(|_| FAILED)?.take() else {
            return Ok(());
        };
        match update {
            ConfigUpdate::Options(options) => {
                self.publish(options?)?;
                self.modes = false;
            }
            ConfigUpdate::Mode(mode) if self.modes => {
                let option = self
                    .options
                    .iter_mut()
                    .find(|o| o["id"] == MODE)
                    .ok_or(FAILED)?;
                if !accepts(option, &mode) {
                    return Err(FAILED);
                }
                option["currentValue"] = mode;
            }
            ConfigUpdate::Mode(_) => (),
        }
        Ok(())
    }

    pub(super) async fn change(&mut self, change: &Value) -> Result<()> {
        self.apply(&change_values(change)?, None).await
    }

    async fn set_option(
        &self,
        request: SetSessionConfigOptionRequest,
    ) -> Result<Vec<SessionConfigOption>> {
        let (cx, _) = self.acp()?;
        let Some(pending) = self.pending.clone() else {
            return cx
                .send_request(request)
                .block_task()
                .await
                .map(|r| r.config_options)
                .map_err(|_| FAILED);
        };
        // 切模型后，旧档位公告可能晚于下一次请求。完整响应取代它之前的公告，
        // 必须在 SDK 分发下一帧前清除，不能在等待任务恢复执行后误删更新的公告。
        let request = cx.prepare_request(request);
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _cancel = CancelWrite(request.cancellation_handle());
        request
            .on_receiving_result(async move |result| {
                let options = result.map_err(|_| FAILED).and_then(|response| {
                    pending.lock().map_err(|_| FAILED)?.take();
                    Ok(response.config_options)
                });
                let _ = tx.send(options);
                Ok(())
            })
            .map_err(|_| FAILED)?;
        rx.await.map_err(|_| FAILED)?
    }

    fn model(&self) -> Option<&Value> {
        model_option(&self.options)
    }

    fn route(&self, defaults: &mut Value, native: &str) -> Result<()> {
        let Some(option) = self.model() else {
            return Ok(());
        };
        let id = option["id"].as_str().ok_or(FAILED)?;
        let previous = defaults.get(id).unwrap_or(&option["currentValue"]);
        let (provider, _) = native.split_once('/').ok_or(FAILED)?;
        // 只保留同供应商且仍在目录中的完整 ID。跨供应商时禁止按末尾模型名猜测目标。
        if !previous
            .as_str()
            .is_some_and(|v| v.split_once('/').is_some_and(|(p, _)| p == provider))
            || !accepts(option, previous)
        {
            defaults[id] = json!(native);
        }
        Ok(())
    }

    async fn refresh(&mut self, values: &Value) -> Result<()> {
        let option = self.model();
        let id = option.and_then(|o| o["id"].as_str()).unwrap_or("model");
        let value = &values[id];
        if !value.is_string() || option.is_some_and(|o| accepts(o, value)) {
            return Ok(());
        }
        // 仅对声明 CodeFree 私有能力的已登录连接刷新原会话。完整替换后仍须按标准选项校验和设置。
        let (cx, id) = self.acp()?;
        let request = UntypedMessage::new("_codefree/refreshModel", json!({"id":id,"model":value}))
            .map_err(|_| FAILED)?;
        let result = cx
            .send_request(request)
            .block_task()
            .await
            .map_err(|_| FAILED)?;
        if !result.is_null() {
            let options: Vec<SessionConfigOption> =
                serde_json::from_value(result).map_err(|_| FAILED)?;
            self.publish(options.into_iter().map(|o| json!(o)).collect())?;
            self.modes = false;
        }
        Ok(())
    }

    pub(super) async fn apply(
        &mut self,
        values: &Value,
        mut invalid: Option<&mut Vec<String>>,
    ) -> Result<()> {
        if self.refresh_model && invalid.is_none() {
            self.refresh(values).await?;
        }
        let mut pending = values.as_object().ok_or(FAILED)?.clone();
        while !pending.is_empty() {
            // 每次响应替换整组选项。优先切模型，随后按新列表的声明顺序校验依赖项。
            let available = self
                .options
                .iter_mut()
                .filter(|o| o["id"].as_str().is_some_and(|id| pending.contains_key(id)));
            let Some(option) = available.min_by_key(|o| !is_model(o)) else {
                invalid
                    .ok_or(FAILED)?
                    .extend(pending.into_iter().map(|(id, _)| id));
                break;
            };
            let id = option["id"].as_str().ok_or(FAILED)?.to_owned();
            let value = pending.remove(&id).ok_or(FAILED)?;
            if !accepts(option, &value) {
                invalid.as_deref_mut().ok_or(FAILED)?.push(id);
                continue;
            }
            if value == option["currentValue"] {
                continue;
            }
            if let Endpoint::Codex(models) = &self.endpoint {
                option["currentValue"] = value;
                if id == "model" {
                    models.dependent(&mut self.options, &Value::Null, &Value::Null)?;
                }
            } else if id == APPROVAL {
                if self.approval.is_none() {
                    return Err(FAILED);
                }
                self.approval = Some(value.clone());
                option["currentValue"] = value;
            } else if self.modes && id == MODE {
                let Endpoint::Acp(cx, session) = &self.endpoint else {
                    return Err(FAILED);
                };
                cx.send_request(SetSessionModeRequest::new(
                    session.clone(),
                    value.as_str().ok_or(FAILED)?.to_owned(),
                ))
                .block_task()
                .await
                .map_err(|_| FAILED)?;
                option["currentValue"] = value;
            } else {
                let value = match value.as_bool() {
                    Some(b) => SessionConfigOptionValue::boolean(b),
                    None => {
                        SessionConfigOptionValue::value_id(value.as_str().ok_or(FAILED)?.to_owned())
                    }
                };
                let options = self
                    .set_option(SetSessionConfigOptionRequest::new(
                        self.acp()?.1.clone(),
                        id,
                        value,
                    ))
                    .await?;
                self.modes = false;
                self.publish(options.into_iter().map(|o| json!(o)).collect())?;
            }
        }
        Ok(())
    }

    async fn defaults(
        &mut self,
        saved: &Value,
        requested: Option<&Value>,
    ) -> Result<(Value, Option<Value>)> {
        let legacy = saved
            .get("legacy")
            .filter(|_| saved["legacyPolicy"] != "preserve");
        // 目标模型可能才公布旧思考档位。先切模型，再精确映射其余字段。
        if requested.is_none()
            && saved["configured"] == false
            && let Some(source) = legacy
            && let Some(id) = self.model().and_then(|o| o["id"].as_str())
            && let Some(value) = migrate(source, &self.options)["values"].get(id)
        {
            self.apply(&json!({(id):value}), None).await?;
        }
        let migration = legacy.map(|v| migrate(v, &self.options));
        let defaults = if let Some(requested) = requested {
            requested.clone()
        } else if saved["configured"] == false
            && let Some(m) = &migration
        {
            m["values"].clone()
        } else {
            saved["values"].clone()
        };
        Ok((defaults, migration))
    }

    pub(super) async fn restore_options(
        &mut self,
        frozen: Option<&Value>,
        overrides: [Option<&Value>; 2],
        confirmed: Option<&Value>,
        native: Option<&str>,
    ) -> Result<()> {
        // 首次初始化严格应用冻结值，恢复时仅沿用该任务已确认的选项。
        if let Some(saved) = frozen {
            let (mut defaults, _) = self.defaults(saved, None).await?;
            // 默认模型已下架时，先按本次显式选择校验依赖档位。冻结记录保持原样，失败后仍能重试。
            if let Some(model) = self.model()
                && let Some(id) = model["id"].as_str()
                && defaults.get(id).is_some_and(|old| !accepts(model, old))
                && let Some(value) = overrides.into_iter().flatten().find_map(|v| v.get(id))
            {
                defaults[id] = value.clone();
            }
            if let Some(model) = native {
                self.route(&mut defaults, model)?;
            }
            self.apply(&defaults, None).await?;
        }
        if let Some(model) = native {
            let mut values = confirmed.cloned().unwrap_or_else(|| json!({}));
            self.route(&mut values, model)?;
            // 同供应商保留任务选择。跨供应商时必须先确认新模型，不能把它当作普通过期项跳过。
            if let Some(id) = self
                .model()
                .and_then(|o| o["id"].as_str())
                .map(str::to_owned)
                && let Some(value) = values.as_object_mut().ok_or(FAILED)?.remove(&id)
            {
                self.apply(&json!({(id):value}), None).await?;
            }
            self.apply(&values, Some(&mut vec![])).await?;
        } else if let Some(values) = confirmed {
            self.apply(values, Some(&mut vec![])).await?;
        }
        Ok(())
    }

    async fn configure(mut self, req: Request<'_>, saved: &Value) -> Result<Value> {
        if req
            .generation
            .as_ref()
            .is_some_and(|job| job.stop.is_cancelled())
        {
            return Err(FAILED);
        }
        let replace = req.method == "settings.write";
        let (mut defaults, migration) = self
            .defaults(saved, replace.then_some(&req.params["values"]))
            .await?;
        if let Some(native) = req.native_model.as_deref() {
            self.route(&mut defaults, native)?;
        }
        let mut invalid = Vec::new();
        self.apply(&defaults, (!replace).then_some(&mut invalid))
            .await?;
        if req.method == "application.generate" {
            // 应用模型只覆盖本次临时会话，不能回写用户默认值。
            if let Some(model) = req.params["preferences"]["defaultModel"].as_str() {
                let id = self
                    .model()
                    .and_then(|m| m["id"].as_str())
                    .ok_or(FAILED)?
                    .to_owned();
                self.apply(&json!({(id):model}), None).await?;
            }
            if matches!(self.endpoint, Endpoint::Codex(_)) {
                return preview_page(self.options);
            }
            let (cx, id) = self.acp()?;
            return req.generation.ok_or(FAILED)?.send(cx, id.clone()).await;
        }
        if req.method == "settings.preview" {
            // 切换选项时旧草稿可以包含已消失的依赖项，但本次选择和直接提交的草稿必须严格校验。
            let change = req.params.get("change");
            self.apply(&req.params["values"], change.map(|_| &mut invalid))
                .await?;
            if let Some(change) = change {
                let id = change["configId"].as_str().ok_or(FAILED)?;
                self.apply(&json!({(id):change["value"]}), None).await?;
            }
            let mut page = preview_page(self.options)?;
            if let (Some(tx), Endpoint::Acp(_, id)) = (req.commands, self.endpoint) {
                page["availableCommands"] = preview::commands(&tx, id.0.as_ref()).await;
            }
            return Ok(page);
        }
        if req.method == "agent.models" {
            return models(&self.options);
        }
        let mut retained = saved
            .get("retainedValues")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if req.method == "settings.config.write" {
            let id = req.params["configId"].as_str().ok_or(FAILED)?;
            defaults[id] = req.params["value"].clone();
            self.apply(&json!({(id):req.params["value"]}), None).await?;
            // 模型变更导致档位消失或被重置时，保留旧值供用户恢复，禁止重新发送。
            let mut confirmed = json!({});
            let by_id: HashMap<_, _> = self
                .options
                .iter()
                .filter_map(|o| Some((o["id"].as_str()?, o)))
                .collect();
            for (key, previous) in defaults.as_object().ok_or(FAILED)? {
                if let Some(o) = by_id
                    .get(key.as_str())
                    .filter(|o| accepts(o, &o["currentValue"]))
                {
                    confirmed[key] = o["currentValue"].clone();
                    if *previous != o["currentValue"] {
                        retained[key] = previous.clone();
                    } else if key == id {
                        retained.as_object_mut().ok_or(FAILED)?.remove(key);
                    }
                } else {
                    retained[key] = previous.clone();
                }
            }
            defaults = confirmed;
            invalid.clear();
        } else if req.method == "agent.legacyDefaults" {
            let mapped = migrate(&req.params["changes"], &self.options);
            if mapped["unmapped"] != json!([]) {
                return Err(FAILED);
            }
            for (key, value) in mapped["values"].as_object().ok_or(FAILED)? {
                defaults[key] = value.clone();
            }
            self.apply(&defaults, None).await?;
            invalid.clear();
        }
        let page = defaults_page(
            self.options,
            &defaults,
            invalid,
            migration.as_ref(),
            &retained,
        )?;
        if !matches!(req.method, "settings.read" | "settings.snapshot.refresh") {
            if !providers::values(&defaults) || !providers::values(&retained) {
                return Err(FAILED);
            }
            let mut patch = json!({"configured":true,"values":defaults});
            if req.method == "settings.config.write" {
                patch["retainedValues"] = retained;
            }
            if let Some(m) = migration {
                patch["migration"] = m;
            }
            *req.patch = Some(patch);
        }
        Ok(page)
    }
}

// 目录来自两端已授权的上传引用或已核对归属的会话记录。保留首次选择顺序，工作目录内的链接不扩大权限。
pub(super) fn session_roots(
    cwd: &Path,
    previous: Option<&Value>,
    directories: Option<&Value>,
) -> Result<Vec<PathBuf>> {
    let mut seen = BTreeSet::new();
    let mut roots = Vec::new();
    let cwd = PathBuf::from(codexly_service::local_catalog::project_path(cwd));
    for (list, stored) in [
        (previous.and_then(|r| r.get("additionalDirectories")), true),
        (directories, false),
    ] {
        let Some(list) = list else {
            continue;
        };
        for entry in list.as_array().ok_or(FAILED)? {
            let path = if stored { entry } else { &entry["path"] };
            let raw = path.as_str().ok_or(FAILED)?;
            let path = Path::new(raw);
            if !path.is_absolute()
                || raw.len() > 32768
                || path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err(FAILED);
            }
            if !path.starts_with(&cwd) && seen.insert(raw) {
                roots.push(path.to_owned());
            }
        }
    }
    if !roots.is_empty()
        && serde_json::to_vec(&roots).map_err(|_| FAILED)?.len() > INITIALIZATION_LIMIT
    {
        return Err(FAILED);
    }
    Ok(roots)
}

// 原生握手可能耗时较长。发送授权前重新解析路径，拒绝已删除、变成文件或重定向到其他位置的目录。
pub(super) async fn verified_roots(roots: Vec<PathBuf>) -> Result<Vec<PathBuf>> {
    if roots.is_empty() {
        return Ok(roots);
    }
    spawn_blocking(move || {
        for root in &roots {
            let real = fs::canonicalize(root).map_err(|_| FAILED)?;
            if !real.is_dir()
                || codexly_service::local_catalog::project_path(&real)
                    != root.to_str().ok_or(FAILED)?
            {
                return Err(FAILED);
            }
        }
        Ok(roots)
    })
    .await
    .map_err(|_| FAILED)?
}

// 只有首次登记中断时才允许目录缺少绑定。已有会话绝不能由恢复日志静默替换。
pub(super) async fn initialization(
    base: &Path,
    key: &str,
    task: &Value,
    cwd: &Path,
) -> Result<Option<Value>> {
    let Some(record) = acp_records::initialization(base, key, task)
        .await
        .map_err(|_| FAILED)?
    else {
        return Ok(None);
    };
    let pending = record["phase"] == "pending";
    let unsent = record["firstPromptUnsent"] == true;
    if (!pending && record["phase"] != "done")
        || (record.get("firstPromptUnsent").is_some() && (!unsent || task["provider"] != "codex"))
        || record.get("settings").is_some() != (pending || unsent)
        || (task["sessionId"].is_null() && (!pending || record.get("replacesSessionId").is_some()))
        || (!task["sessionId"].is_null()
            && record["sessionId"] != task["sessionId"]
            && !(pending && unsent && record["replacesSessionId"] == task["sessionId"]))
        || record
            .get("replacesSessionId")
            .is_some_and(|v| v.as_str().is_none_or(str::is_empty))
        || record.as_object().ok_or(FAILED)?.keys().any(|k| {
            !matches!(
                k.as_str(),
                "version"
                    | "phase"
                    | "firstPromptUnsent"
                    | "settings"
                    | "taskId"
                    | "provider"
                    | "projectId"
                    | "sessionId"
                    | "cwd"
                    | "configuration"
                    | "additionalDirectories"
                    | "replacesSessionId"
            )
        })
    {
        return Err(FAILED);
    }
    if let Some(saved) = record.get("settings") {
        providers::validate_stored(saved)?;
    }
    let previous = Path::new(record["cwd"].as_str().ok_or(FAILED)?);
    if !previous.is_absolute()
        || tokio::fs::canonicalize(previous)
            .await
            .map_err(|_| FAILED)?
            != cwd
    {
        return Err(FAILED);
    }
    if record
        .get("configuration")
        .is_some_and(|v| !providers::values(v))
    {
        return Err(FAILED);
    }
    Ok(Some(record))
}

pub(super) async fn claim_initialization(
    host: &Host,
    base: &Path,
    key: &str,
) -> Result<(PathBuf, String, String)> {
    let dir = private_directory(&base.join("session-initialization")).await?;
    let lock = format!(
        "session:{}",
        codexly_service::local_catalog::project_path(&dir.join(key))
    );
    let owner = Catalog::claim(host, &lock).await?.ok_or(FAILED)?;
    Ok((dir, lock, owner))
}

// 先在初始化锁内复核原日志和任务，再用目录的不可改绑约束发布原生 ID。
// 回执丢失时保留 pending，下一次从目录和日志重新判断，不重复创建会话。
pub(super) async fn recover_binding(
    host: &Host,
    base: &Path,
    key: &str,
    task: &Value,
    cwd: &Path,
    record: &Value,
    cancel: &CancellationToken,
) -> Result<Value> {
    let (_, lock, owner) = claim_initialization(host, base, key).await?;
    let result = async {
        if initialization(base, key, task, cwd).await?.as_ref() != Some(record) {
            return Err(FAILED);
        }
        bind(host, task, record, cancel).await
    }
    .await;
    Catalog::release(host, &lock, &owner).await?;
    result
}

async fn bind(
    host: &Host,
    task: &Value,
    record: &Value,
    cancel: &CancellationToken,
) -> Result<Value> {
    if host
        .call("task.read", json!({"id":task["id"]}))
        .await
        .as_ref()
        != Some(task)
        || cancel.is_cancelled()
    {
        return Err(FAILED);
    }
    let mut expected = task.clone();
    expected["sessionId"] = record["sessionId"].clone();
    if !task["sessionId"].is_null() {
        // 替换只允许从日志明确记载的旧绑定切换。回执丢失时由下次读取判定是否已提交，不重试创建。
        if task["provider"] != "codex"
            || task["status"] != "idle"
            || record["firstPromptUnsent"] != true
            || record["replacesSessionId"] != task["sessionId"]
            || record["sessionId"] == task["sessionId"]
        {
            return Err(FAILED);
        }
        let change = json!({"id":task["id"],"expectedSessionId":task["sessionId"],"sessionId":record["sessionId"]});
        if host.call("acp.session.rebind", change).await != Some(Value::Bool(true)) {
            return Err(FAILED);
        }
        return Ok(expected);
    }
    let patch = json!({"id":task["id"],"provider":task["provider"],"projectId":task["projectId"],"sessionId":record["sessionId"]});
    host.call("task.patch", patch)
        .await
        .filter(|row| row == &expected)
        .ok_or(FAILED)
}

mod create;
pub(super) use create::{Creation, create};

fn confirmed_record(task: &Value) -> Value {
    json!({
        "version":1, "phase":"done", "taskId":task["id"], "provider":task["provider"],
        "projectId":task["projectId"], "cwd":task["cwd"], "sessionId":task["sessionId"]
    })
}

pub(super) enum Save<'a> {
    Config(&'a Value),
    Prompt(&'a Value, &'a [PathBuf]),
}

pub(super) async fn save_configuration(
    host: &Host,
    base: &Path,
    key: &str,
    task: &Value,
    previous: Option<Value>,
    save: Save<'_>,
    cancel: &CancellationToken,
) -> Result<Value> {
    let (dir, lock, owner) = claim_initialization(host, base, key).await?;
    // Agent 往返期间不占用初始化锁。拿锁后复核任务和完整旧记录，拒绝覆盖并发修改。
    let result = async {
        let current = host.call("task.read", json!({"id":task["id"]})).await;
        if cancel.is_cancelled() || current.as_ref() != Some(task) {
            return Err(FAILED);
        }
        let mut next = previous.clone().unwrap_or_else(|| confirmed_record(task));
        if next["phase"] == "pending" {
            next["phase"] = json!("done");
            if next["firstPromptUnsent"] != true {
                next.as_object_mut().ok_or(FAILED)?.remove("settings");
            }
            if next.get("configuration").is_none() {
                next["configuration"] = json!({});
            }
        }
        // 首次发送前持久化关闭空会话替换窗口。即便发送回执丢失，也不能重建后再发。
        let options = match save {
            Save::Config(options) => options,
            Save::Prompt(options, roots) => {
                if !roots.is_empty() {
                    next["additionalDirectories"] = json!(roots);
                }
                if next["firstPromptUnsent"] == true {
                    next.as_object_mut()
                        .ok_or(FAILED)?
                        .remove("firstPromptUnsent");
                    next.as_object_mut().ok_or(FAILED)?.remove("settings");
                }
                if next.get("configuration").is_none() {
                    next["configuration"] = json!({});
                }
                options
            }
        };
        // 模型切换可能重置其他选项。只合并 Agent 最新公布的值，暂时隐藏的选项继续保留。
        for option in options.as_array().ok_or(FAILED)? {
            let id = option["id"].as_str().ok_or(FAILED)?;
            next["configuration"][id] = option["currentValue"].clone();
        }
        if !providers::values(&next["configuration"]) {
            return Err(FAILED);
        }
        let key = key.to_owned();
        let cancel = cancel.clone();
        spawn_blocking(move || {
            let current =
                records::read_limited(&dir, &key, INITIALIZATION_LIMIT).map_err(|_| FAILED)?;
            if current != previous || cancel.is_cancelled() {
                return Err(FAILED);
            }
            if previous.as_ref() == Some(&next) {
                return Ok(next);
            }
            providers::publish_limited(&dir, &key, &next, INITIALIZATION_LIMIT)?;
            Ok(next)
        })
        .await
        .map_err(|_| FAILED)?
    }
    .await;
    Catalog::release(host, &lock, &owner).await?;
    result
}

pub(super) struct Resume<'a> {
    pub mismatch: &'a OnceLock<String>,
    pub overrides: [Option<&'a Value>; 2],
    pub observer: Option<snapshot::Observer>,
    pub roots: Vec<PathBuf>,
    pub id: &'a str,
    pub cwd: &'a Path,
    pub frozen: Option<&'a Value>,
    pub values: Option<&'a Value>,
    pub change: Option<&'a Value>,
    pub live: Option<(
        &'a connection::pool::Group,
        tokio::sync::mpsc::Receiver<connection::live::Request>,
    )>,
    pub include_state: bool,
    pub updates: connection::live::SharedUpdates,
}

pub(super) const MISSING: &str = "ACP_SESSION_MISSING";

// 旧适配器只在首行返回诊断。完整匹配两种已知格式，禁止从普通错误的附加说明提取路由。
pub(super) fn legacy_provider(detail: &str) -> Option<&str> {
    let line = detail.lines().next()?;
    let line = line
        .strip_prefix("failed to load configuration: ")
        .unwrap_or(line);
    if let Some(rest) = line.strip_prefix("Cannot change this thread's model provider from `") {
        let (old, new) = rest.strip_suffix("` on resume.")?.split_once("` to `")?;
        return (!new.is_empty() && !new.contains('`')).then_some(old);
    }
    let quoted = line
        .strip_prefix("This chat uses model provider ")?
        .split_once(", which is no longer configured.")?
        .0;
    quoted
        .strip_prefix('“')
        .and_then(|s| s.strip_suffix('”'))
        .or_else(|| quoted.strip_prefix('"')?.strip_suffix('"'))
}

// 只接受 ACP 规定的错误码或 Codex 适配器明确指向本会话的诊断，不能按模糊字符串重建。
pub(super) fn restore_error(
    error: agent_client_protocol::Error,
    id: &str,
    mismatch: &OnceLock<String>,
) -> &'static str {
    let detail = match i32::from(error.code) {
        -32002 => return MISSING,
        -32603 => error.data.as_ref().and_then(|d| d["details"].as_str()),
        // 只接受明确指向本次恢复线程的占用报告，调用方还会核对引擎身份。
        -32600
            if error.data.as_ref().is_some_and(|data| {
                data["reason"] == "thread_active_writer" && data["threadId"] == id
            }) =>
        {
            return EXTERNAL_WRITER;
        }
        -32600 => Some(error.message.as_str()),
        1001 if error.message
            == format!(
                "Session {id} had no messages yet and was lost when the Codex app-server restarted. Start a new session."
            ) =>
        {
            return MISSING;
        }
        _ => None,
    };
    let data = error.data.as_ref().unwrap_or(&Value::Null);
    if matches!(i32::from(error.code), -32600 | -32603)
        && data.get("sessionId").is_none_or(|s| s == id)
    {
        let target = match data.get("reason") {
            Some(reason)
                if matches!(
                    reason.as_str(),
                    Some("model_provider_mismatch" | "model_provider_not_configured")
                ) =>
            {
                data["modelProvider"].as_str()
            }
            None => detail.and_then(legacy_provider),
            _ => None,
        };
        if let Some(target) = target.filter(|v| v.chars().take(129).count() <= 128) {
            let _ = mismatch.set(target.to_owned());
            return FAILED;
        }
    }
    if detail.is_some_and(|s| {
        s == format!("no rollout found for thread id {id}")
            || s == format!("thread not found: {id}")
    }) {
        MISSING
    } else {
        FAILED
    }
}

pub(super) async fn resume(
    cx: &ConnectionTo<Agent>,
    request: Resume<'_>,
    native_model: Option<&str>,
    codefree: bool,
    can_resume: bool,
    close: bool,
    agy: bool,
) -> Result<Value> {
    let Resume {
        mismatch,
        overrides,
        observer,
        roots,
        id,
        cwd,
        frozen,
        values,
        change,
        live,
        include_state,
        updates,
    } = request;
    let (group, commands) = live.unzip();
    #[cfg(windows)]
    let cwd = dunce::simplified(cwd);
    let roots = verified_roots(roots).await?;
    let id = SessionId::new(id);
    // 只支持 loadSession 的 v1 Agent 也能续聊。恢复失败必须保留原绑定，不能静默新建会话。
    let session = if can_resume {
        let request = ResumeSessionRequest::new(id.clone(), cwd).additional_directories(roots);
        timeout(
            Duration::from_secs(30),
            cx.send_request(request).block_task(),
        )
        .await
        .map_err(|_| FAILED)?
        .map(|s| (s.config_options, s.modes))
    } else {
        let request = LoadSessionRequest::new(id.clone(), cwd).additional_directories(roots);
        updates.lock().map_err(|_| FAILED)?.loading = true;
        let result = timeout(
            Duration::from_secs(120),
            cx.send_request(request).block_task(),
        )
        .await;
        updates.lock().map_err(|_| FAILED)?.loading = false;
        result
            .map_err(|_| FAILED)?
            .map(|s| (s.config_options, s.modes))
    }
    .map_err(|e| restore_error(e, id.0.as_ref(), mismatch));
    let (options, modes) = match session {
        Ok(session) => session,
        Err(error) => {
            // 常驻连接的首个配置请求已入队，保留恢复失败类别给持有任务锁的调用方。
            if let Some(mut requests) = commands
                && let Ok(first) = requests.try_recv()
            {
                let _ = first.reply.send(Err(error));
            }
            return Err(error);
        }
    };
    // 恢复原会话只重用任务已确认的选项，忽略过期项。不能登记后台身份或套用新会话默认值。
    let result = timeout(Duration::from_secs(60), async {
        let pending = updates.lock().map_err(|_| FAILED)?.config.clone();
        let mut state =
            Session::open(cx, id.clone(), options, modes, codefree, agy, Some(pending))?;
        state
            .restore_options(frozen, overrides, values, native_model)
            .await?;
        state.apply_pending()?;
        if let Some(change) = change {
            state.change(change).await?;
        }
        Result::Ok(state)
    })
    .await;
    let result = match result {
        Ok(Ok(state)) => serve(state, updates, observer, commands, include_state).await,
        _ => Err(FAILED),
    };
    if close {
        if result.is_err()
            && let Some(group) = group
        {
            group.quarantine(id.0.as_ref());
        }
        connection::close_session(cx, id).await?;
    }
    result
}

// agy 接受引导后会给旧请求回 end_turn。新请求负责后续输出和真正的终态，
// 如果新请求先被拒绝，原请求仍然有效，只有明确的参数错误才允许重新投递。
async fn steer_antigravity<F>(
    current: &mut F,
    mut next: F,
    reply: tokio::sync::oneshot::Sender<Result<Value>>,
) where
    F: Future<Output = std::result::Result<PromptResponse, agent_client_protocol::Error>> + Unpin,
{
    let handoff = async {
        let response = tokio::select! {
            biased;
            previous = &mut *current => {
                *current = next;
                previous
            }
            result = &mut next => match result {
                Err(e) if e.code == agent_client_protocol::ErrorCode::INVALID_PARAMS => return Ok(Value::Bool(false)),
                result => result,
            }
        };
        match response {
            Ok(r) if r.stop_reason == StopReason::EndTurn => Ok(Value::Bool(true)),
            _ => Err(FAILED),
        }
    };
    tokio::pin!(handoff);
    match timeout(Duration::from_secs(25), &mut handoff).await {
        Ok(result) => {
            let _ = reply.send(result);
        }
        Err(_) => {
            // 超时只释放提交方，继续跟踪两个请求，避免迟到的回执误结束回合。
            let _ = reply.send(Err(FAILED));
            let _ = handoff.await;
        }
    }
}

fn prompt_error(error: &agent_client_protocol::Error) -> String {
    fn bounded(text: &str) -> &str {
        let text = text.trim();
        &text[..text.floor_char_boundary(8192)]
    }
    // 只提取面向用户的错误文本。Codex 常把具体原因放在 details，整个 data 还可能含请求头和调试信息。
    let data = error.data.as_ref().unwrap_or(&Value::Null);
    let message = bounded(&error.message);
    let generic = message.is_empty() || message.eq_ignore_ascii_case("Internal error");
    let message = if generic {
        match error.code {
            agent_client_protocol::ErrorCode::AUTH_REQUIRED => "Authentication required",
            agent_client_protocol::ErrorCode::QUOTA_EXCEEDED => "Quota exceeded",
            _ => message,
        }
    } else {
        message
    };
    let detail = [
        &data["details"],
        &data["message"],
        &data["error"]["message"],
        &data["error"],
        if generic {
            data.get("reason").unwrap_or(data)
        } else {
            data
        },
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(bounded)
    .find(|s| !s.is_empty() && !s.eq_ignore_ascii_case("Internal error"));
    let text = match detail {
        Some(reason)
            if message.eq_ignore_ascii_case("Internal error") || reason.contains(message) =>
        {
            reason.to_owned()
        }
        Some(reason) if !message.contains(reason) => format!("{message}\n{reason}"),
        _ => message.to_owned(),
    };
    redact(text)
}

pub(super) fn redact(mut text: String) -> String {
    text.retain(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'));
    // 错误随回合落盘，限制体积并遮盖错误行中常见的内联凭据。
    static SECRET: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?ix)
            (\b(?:bearer\s+|(?:authorization|[a-z_-]*api[_-]?key|[a-z_-]*token|password|secret)
                ["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?))[^\s"',;&]+
            | \bsk-[a-z0-9_-]{12,}
            | https?://[^/\s@]+@
        "#,
        )
        .unwrap()
    });
    let redacted = SECRET.replace_all(&text, "$1[redacted]");
    let trimmed = redacted.trim();
    trimmed[..trimmed.floor_char_boundary(8192)].to_owned()
}

// 只在 ACP 出口转换 SDK 类型。取走字符串所有权，避免重新编码图片和附件。
fn acp_blocks(blocks: Vec<Value>) -> Result<Vec<agent_client_protocol::v1::schema::ContentBlock>> {
    serde_json::from_value(Value::Array(blocks)).map_err(|_| FAILED)
}

// 创建后不能恢复的 Agent 与恢复连接共用同一命令循环，保留配置、审批和取消语义。
pub(super) async fn serve(
    mut state: Session<'_>,
    updates: connection::live::SharedUpdates,
    observer: Option<snapshot::Observer>,
    commands: Option<tokio::sync::mpsc::Receiver<connection::live::Request>>,
    include_state: bool,
) -> Result<Value> {
    let (cx, id) = state.acp()?;
    let id = id.clone();
    // 在处理请求时取快照，避免 session/close 期间的通知更改已完成的读取。
    let response = |options: Vec<Value>, full: bool| {
        let mut latest = updates.lock().map_err(|_| FAILED)?;
        if let Some(observer) = &mut latest.observer {
            observer.observe(&options, false);
        }
        let options = Value::Array(options);
        if full {
            latest.snapshot(options)
        } else {
            Ok(options)
        }
    };
    use connection::live::{SessionCommand, Steering};
    // 仅在目标会话恢复并确认初始选项后接受实时公告。
    updates.lock().map_err(|_| FAILED)?.observer = observer;
    if let Some(mut commands) = commands {
        let mut changes = {
            let mut state = updates.lock().map_err(|_| FAILED)?;
            state.goal.ready = true;
            state.publish_activity();
            state.changed.subscribe()
        };
        loop {
            let request = tokio::select! {
                changed=changes.changed()=>{changed.map_err(|_|FAILED)?;state.publish_state(&updates).await?;continue;}
                command=commands.recv()=>match command{Some(r)=>r,None=>break},
            };
            let reading = matches!(request.command, SessionCommand::ReadState);
            let result = match request.command {
                // 排队期间原回合可能已经结束，空闲连接绝不把引导转成新 prompt。
                SessionCommand::Steer(..) => {
                    let _ = request.reply.send(Ok(Value::Bool(false)));
                    continue;
                }
                SessionCommand::Rewind(point) => {
                    let outcome = connection::cursors::rewind(cx, &id, &updates, point).await;
                    let _ = request.reply.send(outcome.map(Value::Bool));
                    continue;
                }
                SessionCommand::Goal(action) => {
                    updates.lock().map_err(|_| FAILED)?.goal.control(
                        cx,
                        &id,
                        action,
                        request.reply,
                    );
                    continue;
                }
                SessionCommand::ReadState => state.apply_pending().and_then(|()| response(state.options.clone(),true)),
                SessionCommand::Config {values,include_state} => async {
                    state.apply_pending()?;
                    if let Some(values) = values {
                        timeout(Duration::from_secs(60), state.apply(&values,None)).await.map_err(|_|FAILED)??;
                    }
                    response(state.options.clone(),include_state)
                }.await,
                SessionCommand::Prompt(prompt) => async {
                    state.apply_pending()?;
                    {
                        let mut active = updates.lock().map_err(|_| FAILED)?;
                        active.output = Some(prompt.output.clone());
                        active.auto_approve = state.approval.as_ref().is_some_and(|v| v == "never");
                    }
                    state.publish_state(&updates).await?;
                    let send_prompt = |blocks| Box::pin(cx.send_request(PromptRequest::new(id.clone(), blocks)).block_task());
                    let mut prompt_response = send_prompt(acp_blocks(prompt.blocks)?);
                    // 取消和宽限期属于整个回合。agy 更换当前请求时不能重复取消或重置计时。
                    let interrupt=async {
                        prompt.interrupt.cancelled().await;
                        let sent=cx.send_notification(CancelNotification::new(id.clone())).is_ok();
                        let _=prompt.output.send(PromptEvent::Interrupted).await;
                        if sent {tokio::time::sleep(Duration::from_secs(5)).await;}
                    };
                    tokio::pin!(interrupt);
                    // 复用会话已经验证的配置和命令公告，绝不为快照发第二次 resume。
                    let result=loop {
                        tokio::select! {
                            biased;
                            result=&mut prompt_response=>break Some(result),
                            ()=&mut interrupt=>break None,
                            changed=changes.changed()=>{changed.map_err(|_|FAILED)?;state.publish_state(&updates).await?;}
                            Some(read)=commands.recv()=>{
                                if let SessionCommand::Steer(protocol,blocks)=read.command{
                                    if prompt.interrupt.is_cancelled(){
                                        let _=read.reply.send(Ok(Value::Bool(false)));
                                        continue;
                                    }
                                    if matches!(protocol, Steering::Antigravity) {
                                        let confirm = steer_antigravity(&mut prompt_response, send_prompt(acp_blocks(blocks)?), read.reply);
                                        tokio::select! {
                                            ()=&mut interrupt=>break None,
                                            ()=confirm=>continue,
                                        }
                                    }
                                    let Ok(req)=UntypedMessage::new("_session/steering",json!({"sessionId":id,"prompt":blocks,"_meta":{"steering":{"idleBehavior":"promptRequired"}}})) else {
                                        let _=read.reply.send(Ok(Value::Bool(false)));
                                        continue;
                                    };
                                    // 原回合可能先返回。继续轮询取消和终态，等待这一次引导确认后再释放连接。
                                    let steering=async {
                                        let response=timeout(Duration::from_secs(25),cx.send_request(req).block_task()).await;
                                        let outcome=match response{
                                            Ok(Ok(v)) if v["outcome"]=="injected"=>Ok(Value::Bool(true)),
                                            Ok(Ok(v)) if v["outcome"]=="promptRequired" && v["reason"]=="noRunningTurn"=>Ok(Value::Bool(false)),
                                            _=>Err(FAILED)
                                        };
                                        let _=read.reply.send(outcome);
                                    };
                                    tokio::pin!(steering);
                                    tokio::select!{
                                        ()=&mut steering=>continue,
                                        result=&mut prompt_response=>{steering.await;break Some(result);}
                                        ()=&mut interrupt=>break None,
                                    }
                                }
                                if let SessionCommand::Goal(action)=read.command{
                                    updates.lock().map_err(|_|FAILED)?.goal.control(cx,&id,action,read.reply);
                                    continue
                                }
                                let snapshot=(||{
                                    if !matches!(read.command,SessionCommand::ReadState) { return Err(FAILED); }
                                    state.apply_pending()?;
                                    response(state.options.clone(),true)
                                })();
                                let _=read.reply.send(snapshot);
                            }
                        }
                    };
                    {
                        let mut state=updates.lock().map_err(|_|FAILED)?;
                        state.output=None;
                        state.auto_approve=false;
                        state.prompted=true;
                    }
                    // 会话命令只返回固定错误码。通过本轮独占的输出通道传递原因，不影响连接回收和其他会话。
                    if let Some(Err(error)) = &result {
                        let _ = prompt.output.send(PromptEvent::Failed(prompt_error(error))).await;
                    }
                    state.publish_state(&updates).await?;
                    match result {
                        Some(result)=>result.map(|r|json!(r.stop_reason)).map_err(|_|FAILED),
                        None=>{
                            // 超时后隔离该会话，由共享进程等待其余任务收尾。
                            commands.close();
                            Ok(json!("cancelled"))
                        }
                    }
                }.await,
            };
            if commands.is_closed() {
                let _ = request.reply.send(result);
                return Err(FAILED);
            }
            let failed = result.is_err();
            // 只读快照的调用方可能已切换任务，丢弃回执不能关闭仍在交付后台活动的连接。
            if (request.reply.send(result).is_err() && !reading) || failed {
                break;
            }
        }
    }
    response(state.options, include_state)
}

pub(super) async fn run(
    cx: &ConnectionTo<Agent>,
    engine: &str,
    req: Request<'_>,
    saved: &Value,
    caps: &SessionCapabilities,
    agy: bool,
    pool: Option<&connection::pool::Group>,
) -> Result<Value> {
    #[cfg(windows)]
    let cwd = dunce::simplified(req.cwd);
    #[cfg(not(windows))]
    let cwd = req.cwd;
    // session/options 不创建会话，也不发送命令公告。只有无需应用配置的只读请求才能使用它。
    let read_only = match req.method {
        "settings.read" | "settings.snapshot.refresh" | "agent.models" => true,
        "settings.preview" => {
            req.commands.is_none()
                && req.params.get("change").is_none()
                && req.params["values"]
                    .as_object()
                    .is_some_and(|v| v.is_empty())
        }
        _ => false,
    };
    if caps.options.is_some()
        && read_only
        && req.native_model.is_none()
        && saved["values"].as_object().is_some_and(|v| v.is_empty())
        && saved
            .get("legacy")
            .is_none_or(|v| v.as_object().is_some_and(|m| m.is_empty()))
    {
        let response = timeout(
            Duration::from_secs(30),
            cx.send_request(SessionOptionsRequest::new(cwd))
                .block_task(),
        )
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
        let options = checked_options(
            initial_options(response.config_options, response.modes),
            agy.then(|| json!("ask")).as_ref(),
        )?;
        return match req.method {
            "agent.models" => models(&options),
            "settings.preview" => preview_page(options),
            _ => defaults_page(
                options,
                &saved["values"],
                vec![],
                None,
                saved.get("retainedValues").unwrap_or(&json!({})),
            ),
        };
    }
    // Codex 在新会话内读取模型目录。仅连接检测可单独交付已核实的身份，
    // 不重试可能已创建的会话，显式读取、保存及其他错误仍须向调用方报告。
    let inspecting = engine == "codex" && req.method == "settings.snapshot.refresh";
    if let Some(group) = pool {
        group.reserve_preview()?;
    }
    let session = match timeout(
        Duration::from_secs(30),
        cx.send_request(NewSessionRequest::new(cwd)).block_task(),
    )
    .await
    {
        Ok(Ok(session)) => session,
        Err(_) if inspecting => return Ok(Value::Null),
        Ok(Err(error))
            if inspecting
                && i32::from(error.code) == -32603
                && error
                    .data
                    .as_ref()
                    .is_some_and(|d| d["details"] == "Codex did not return any models") =>
        {
            return Ok(Value::Null);
        }
        _ => return Err(FAILED),
    };
    if let Some(group) = pool {
        group.register_preview(session.session_id.0.as_ref())?;
    }
    from_session(cx, engine, req, saved, caps.close.is_some(), agy, session).await
}

pub(super) async fn from_session(
    cx: &ConnectionTo<Agent>,
    engine: &str,
    req: Request<'_>,
    saved: &Value,
    close: bool,
    agy: bool,
    session: NewSessionResponse,
) -> Result<Value> {
    let snapshot = req.method == "settings.snapshot.refresh";
    let generating = req.generation.is_some();
    let id = session.session_id;
    let result = async {
        req.host
            .call(
                "acp.session.background",
                json!({"engine":engine,"sessionId":id}),
            )
            .await
            .ok_or(FAILED)?;
        let state = Session::open(
            cx,
            id.clone(),
            session.config_options,
            session.modes,
            req.refresh_model,
            agy,
            None,
        )?;
        state.configure(req, saved).await
    };
    let page = timeout(
        Duration::from_secs(if generating { 130 } else { 60 }),
        result,
    )
    .await;
    // 校验失败也要关闭后台会话。未声明 close 的 v1 Agent 随独占进程退出。
    if close {
        // 快照已经读完，关闭失败时回收独占进程即可。显式保存仍要求关闭成功。
        let closed = connection::close_session(cx, id);
        if snapshot {
            let _ = timeout(Duration::from_secs(1), closed).await;
        } else {
            closed.await?;
        }
    }
    page.map_err(|_| FAILED)?
}

// 只有启动器显式传入应用目录才读取旧偏好。查看时仅在内存合并，首次明确保存才归档。
pub(super) fn read(dir: &Path, engine: &str, application: Option<&Path>) -> Result<Value> {
    let mut saved = providers::read(dir, engine)?;
    let Some(app) = application else {
        return Ok(saved);
    };
    if saved["configured"] == true || saved.get("legacy").is_some() || engine.starts_with("acp-") {
        return Ok(saved);
    }
    if engine == "codex" {
        // Codex 的旧应用副本已由原生配置接管，不能当作新会话默认值或带回客户端。
        let mut legacy = json!({});
        if let Some(mut file) = records::read_json(app, "agent-settings").map_err(|_| FAILED)? {
            if file["version"] != 1 {
                return Err(FAILED);
            }
            legacy = file["global"].take();
            legacy.as_object_mut().ok_or(FAILED)?.retain(|k, _| {
                !matches!(
                    k.as_str(),
                    "taskTitlePrompt"
                        | "promptOptimizationPrompt"
                        | "defaultAgent"
                        | "defaultModel"
                        | "commitMessagePrompt"
                        | "defaultOpenAppId"
                        | "followUpBehavior"
                        | "pet"
                )
            });
        }
        saved["legacy"] = legacy;
        saved["legacyPolicy"] = json!("preserve");
    }
    Ok(saved)
}

pub(super) fn commit(
    dir: &Path,
    engine: &str,
    application: Option<&Path>,
    before: Value,
    patch: Value,
) -> Result<()> {
    // 协商期间不持锁。锁内保留并发更新的路由，只拒绝已过期的默认值基线。
    let mut current = read(dir, engine, application)?;
    for key in [
        "configured",
        "values",
        "retainedValues",
        "legacy",
        "legacyPolicy",
    ] {
        if current.get(key) != before.get(key) {
            return Err(FAILED);
        }
    }
    let Value::Object(fields) = patch else {
        return Err(FAILED);
    };
    current.as_object_mut().ok_or(FAILED)?.extend(fields);
    providers::publish(dir, engine, &current)
}

#[cfg(test)]
mod option_tests {
    use super::*;

    #[test]
    fn prompt_error_keeps_only_bounded_diagnostics() {
        use agent_client_protocol::Error;
        let error = Error::new(-32603, "服务拒绝请求").data(json!({
            "error":{"message":"HTTP 401\nAuthorization: Bearer private\napi_key=private"},
            "headers":{"cookie":"private"},
            "stack":"private"
        }));
        assert_eq!(
            prompt_error(&error),
            "服务拒绝请求\nHTTP 401\nAuthorization: Bearer [redacted]\napi_key=[redacted]"
        );
        let large = Error::internal_error().data(json!({"message":"错".repeat(3000)}));
        assert_eq!(prompt_error(&large), "错".repeat(8192 / 3));
        assert_eq!(prompt_error(&Error::internal_error().data("超时")), "超时");
        assert_eq!(
            prompt_error(&Error::internal_error().data(json!({"reason":"模型不可用"}))),
            "模型不可用"
        );
    }

    #[test]
    fn option_updates_skip_unknown_controls_and_keep_uncategorized_models() {
        let model = json!({"id":"model","name":"模型","type":"select","currentValue":"m","options":[{"value":"m","name":"M"}]});
        let update = json!({"sessionUpdate":"config_option_update","configOptions":[{"type":"future","id":"other"},model]});
        let ConfigUpdate::Options(Ok(options)) =
            ConfigUpdate::options(&update["configOptions"], None)
        else {
            panic!("未知控件不应使整组配置失效")
        };
        assert_eq!(models(&options).unwrap()["data"][0]["id"], "m");
        assert!(checked_options(vec![model.clone(), model], None).is_err());
        assert!(matches!(
            ConfigUpdate::options(&Value::Null, None),
            ConfigUpdate::Options(Err(_))
        ));
    }
}
