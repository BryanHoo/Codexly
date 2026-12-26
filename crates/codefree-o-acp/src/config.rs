use crate::{session::Session, *};
use reqwest::Method;

pub const APPROVAL: &str = "approval_policy";
const POLICY: &str = "codexly.acp.approvalPolicy";

fn select(id: &str, name: &str, options: Vec<Value>, preferred: &str) -> Value {
    let current = options
        .iter()
        .find(|o| o["value"] == preferred)
        .or_else(|| options.first())
        .map_or("", |o| text(&o["value"]));
    json!({"id":id,"name":name,"category":id,"type":"select","options":options,"currentValue":current})
}

pub async fn load(server: &Server, cwd: &Path) -> Result<Vec<Value>> {
    let (catalog, agents) = timeout(Duration::from_secs(8), async {
        tokio::try_join!(
            server.get("/config/providers", cwd),
            server.get("/agent", cwd)
        )
    })
    .await
    .map_err(|_| failure("CodeFree O 模型或 Agent 配置读取超时，请重试"))??;
    let mut models = vec![];
    let mut preferred = None;
    for provider in array(&catalog["providers"]) {
        let name = string(&provider["id"])?;
        let entries = provider["models"]
            .as_object()
            .ok_or_else(Error::internal_error)?;
        for (id, model) in entries {
            let value = format!("{name}/{id}");
            if preferred.is_none() && catalog["default"][name] == *id {
                preferred = Some(value.clone());
            }
            let variants: Vec<_> = model["variants"]
                .as_object()
                .into_iter()
                .flat_map(|v| v.keys())
                .collect();
            models.push(
                json!({"value":value,"name":model["name"].as_str().unwrap_or(id),
                "variants":variants,"limit":model["limit"]["context"]}),
            );
        }
    }
    let modes = array(&agents)
        .iter()
        .filter(|a| a["hidden"] != true && a["mode"] != "subagent")
        .filter_map(|a| a["name"].as_str())
        .map(|name| json!({"name":name,"value":name}))
        .collect();
    Ok([
        select("model", "模型", models, preferred.as_deref().unwrap_or("")),
        select("mode", "模式", modes, "build"),
    ]
    .into_iter()
    .filter(|o| !array(&o["options"]).is_empty())
    .collect())
}

fn accepts(option: &Value, value: &str) -> bool {
    array(&option["options"])
        .iter()
        .any(|o| o["value"] == value)
}

impl Session {
    pub fn restore(&mut self, record: &Value) {
        let mut policy = select(
            APPROVAL,
            "审批策略",
            vec![
                json!({"value":"ask","name":"逐次审批"}),
                json!({"value":"auto","name":"自动批准待审批操作"}),
                json!({"value":"never","name":"无需审批"}),
                json!({"value":"reject","name":"拒绝待审批操作"}),
            ],
            text(&record["metadata"][POLICY]),
        );
        policy["category"] = json!("permission");
        policy["description"] =
            json!("处理 CodeFree O 发出的工具审批请求。原生规则决定哪些操作需要审批。");
        self.approval
            .send_replace(text(&policy["currentValue"]).to_owned());
        self.options.push(policy);
        let model = &record["model"];
        for opt in &mut self.options {
            let value = match text(&opt["id"]) {
                "model" => format!("{}/{}", text(&model["providerID"]), text(&model["id"])),
                "mode" => text(&record["agent"]).to_owned(),
                _ => continue,
            };
            if accepts(opt, &value) {
                opt["currentValue"] = json!(value);
            }
        }
        self.variants(text(&model["variant"]));
    }

    pub fn value(&self, id: &str) -> &str {
        self.options
            .iter()
            .find(|o| o["id"] == id)
            .map_or("", |o| text(&o["currentValue"]))
    }

    pub fn model(&self) -> Option<&Value> {
        let selected = self.value("model");
        let opt = self.options.iter().find(|o| o["id"] == "model")?;
        array(&opt["options"])
            .iter()
            .find(|o| o["value"] == selected)
    }

    fn variants(&mut self, selected: &str) {
        self.options.retain(|o| o["id"] != "thought_level");
        let Some(model) = self.model() else { return };
        let variants = array(&model["variants"]);
        if !variants.is_empty() {
            let mut choices = vec![json!({"value":"","name":"默认"})];
            choices.extend(variants.iter().map(|v| json!({"value":v,"name":v})));
            self.options
                .push(select("thought_level", "推理强度", choices, selected));
        }
    }

    pub async fn set(&mut self, id: &str, value: &str) -> Result<Value> {
        let i = self
            .options
            .iter()
            .position(|o| o["id"] == id && accepts(o, value))
            .ok_or_else(|| {
                Error::new(
                    -32602,
                    if id == "model" {
                        "Invalid params: CodeFree O 模型不可用"
                    } else {
                        "Invalid params: CodeFree O 配置选项无效"
                    },
                )
            })?;
        if self.value(id) == value {
            return Ok(json!({"configOptions":self.options}));
        }
        let path = session_path(&self.id)?;
        if id == APPROVAL {
            // 读取最新元数据，只写策略。原生 permission PATCH 会追加规则，不能用来更新审批策略。
            let mut record = self.server.get(&path, &self.cwd).await?;
            let mut metadata = record["metadata"].take();
            if !metadata.is_null() && !metadata.is_object() {
                return Err(Error::internal_error());
            }
            metadata[POLICY] = json!(value);
            let saved = self
                .server
                .request(
                    Method::PATCH,
                    &path,
                    &self.cwd,
                    Some(&json!({"metadata":metadata})),
                )
                .await?;
            if server::decode(saved).await?["metadata"][POLICY] != value {
                return Err(failure("CodeFree O 未保存会话审批策略"));
            }
            // 写入确认后才撤回在途的审批卡片。
            self.approval.send_replace(value.to_owned());
        } else {
            let (endpoint, body) = if id == "mode" {
                ("agent", json!({"agent":value}))
            } else {
                let model = if id == "model" {
                    value
                } else {
                    self.value("model")
                };
                let (provider, model) = model.split_once('/').ok_or_else(Error::invalid_params)?;
                let mut body = json!({"model":{"providerID":provider,"id":model}});
                if id == "thought_level" && !value.is_empty() {
                    body["model"]["variant"] = json!(value);
                }
                ("model", body)
            };
            self.server
                .request(
                    Method::POST,
                    &format!("/api{path}/{endpoint}"),
                    &self.cwd,
                    Some(&body),
                )
                .await?;
        }
        self.options[i]["currentValue"] = json!(value);
        if id == "model" {
            self.variants("");
        }
        Ok(json!({"configOptions":self.options}))
    }
}

impl State {
    pub async fn refresh(&self, id: &str, model: &str) -> Result<Value> {
        let handle = self.session(id).await?;
        let mut session = handle.lock().await;
        if session.private || self.turns.lock().await.contains_key(id) {
            return Ok(Value::Null);
        }
        // 串行确认新目录。旧会话通过 Arc 持有旧服务，直到最后一个引用释放。
        let mut last = self.refresh.lock().await;
        let current = self.current.borrow().clone();
        let replace = Arc::ptr_eq(&current, &session.server);
        let candidate = if replace {
            if last.is_some_and(|t| t.elapsed() < Duration::from_secs(10)) {
                return Ok(Value::Null);
            }
            *last = Some(Instant::now());
            Server::start(&self.cwd, false).await?
        } else {
            current
        };
        let catalog = candidate.catalog(&session.cwd).await;
        let options = catalog.options(&candidate, &session.cwd).await?;
        let Some(mut next) = options
            .into_iter()
            .find(|o| o["id"] == "model" && accepts(o, model))
        else {
            return Ok(Value::Null);
        };
        if !self
            .sessions
            .lock()
            .await
            .get(id)
            .is_some_and(|h| Arc::ptr_eq(h, &handle))
            || self.turns.lock().await.contains_key(id)
        {
            return Ok(Value::Null);
        }
        if replace {
            self.current.send_replace(candidate.clone());
        }
        // 保留真实已选值，让后续 set 即使选中新目录的默认值也会写回原生会话。
        next["currentValue"] = json!(session.value("model"));
        session.options.retain(|o| o["id"] != "model");
        session.options.insert(0, next);
        session.command_query = None;
        session.server = candidate;
        session.catalog = catalog;
        session.variants("");
        Ok(json!(session.options))
    }
}
