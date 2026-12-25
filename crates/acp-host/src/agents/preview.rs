use super::*;
use tokio::{
    sync::watch,
    time::{Duration, timeout},
};

pub(super) type Commands = watch::Sender<HashMap<String, Value>>;

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| s.encode_utf16().count() <= 16384)
}

// 公告可早于 session/new 响应。按会话隔离并限制未确认会话的数量，避免串用另一会话的命令。
pub(super) fn notify(tx: &Commands, params: &Value) {
    let update = &params["update"];
    if update["sessionUpdate"] != "available_commands_update" {
        return;
    }
    let Some(id) = params["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 1024)
    else {
        return;
    };
    if let Some(list) = project_commands(&update["availableCommands"]) {
        tx.send_modify(|entries| {
            if entries.len() < 16 || entries.contains_key(id) {
                entries.insert(id.to_owned(), list);
            }
        });
    }
}

pub(super) fn project_commands(value: &Value) -> Option<Value> {
    let items = value.as_array()?;
    if !serde_json::to_vec(items).is_ok_and(|bytes| bytes.len() <= 256 * 1024) {
        return None;
    }
    let list: Option<Vec<_>> = items
        .iter()
        .map(|item| {
            let mut command =
                json!({"name":text(&item["name"])?,"description":text(&item["description"])?});
            if !item["input"].is_null() {
                command["input"] = json!({"hint":text(&item["input"]["hint"])?});
            }
            if let Some(meta) = item.get("_meta").filter(|m| m.is_null() || m.is_object()) {
                command["_meta"] = meta.clone();
            }
            Some(command)
        })
        .collect();
    list.map(Value::Array)
}

pub(super) async fn commands(tx: &Commands, id: &str) -> Value {
    let mut rx = tx.subscribe();
    // 只有请求命令的预览等待异步公告，收到空清单也立即返回。
    let read = async {
        loop {
            if let Some(list) = rx.borrow().get(id) {
                return list.clone();
            }
            if rx.changed().await.is_err() {
                return json!([]);
            }
        }
    };
    timeout(Duration::from_millis(500), read)
        .await
        .unwrap_or_else(|_| json!([]))
}

// 任务只贡献模型专属能力，不能把权限、模式或其他任务选项写入全局草稿。
pub(super) fn model(options: &[Value]) -> Option<Value> {
    let model = options
        .iter()
        .find(|o| o["type"] == "select" && (o["category"] == "model" || o["id"] == "model"))?;
    let id = model["currentValue"]
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 16384)?;
    let scoped: Vec<_> = options
        .iter()
        .filter(|o| {
            matches!(
                o["category"].as_str(),
                Some("thought_level" | "model_config" | "speed")
            ) || matches!(
                o["id"].as_str(),
                Some("thinking" | "reasoning_effort" | "thought_level")
            )
        })
        .collect();
    Some(json!({"modelId":id,"configOptions":scoped}))
}

// 独立探测只补缺，真实会话的最新确认值覆盖同模型并移到末尾。
pub(super) fn merge(page: &mut Value, previous: &Value, observed: Option<Value>) -> Result<()> {
    let mut models = previous
        .get("modelOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(next) = observed {
        models.retain(|m| m["modelId"] != next["modelId"]);
        models.push(next);
    } else if let Some(next) = model(page["configOptions"].as_array().ok_or(FAILED)?)
        && !models.iter().any(|m| m["modelId"] == next["modelId"])
    {
        models.push(next);
    }
    models.drain(..models.len().saturating_sub(128));
    page["modelOptions"] = Value::Array(models);
    Ok(())
}

pub(super) async fn workspace(base: &Path) -> Result<PathBuf> {
    let cache = providers::private_directory(&base.join("config-cache")).await?;
    providers::private_directory(&cache.join("workspace")).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_cache_keeps_confirmed_models_and_evicts_oldest() {
        let models: Vec<_> = (0..128)
            .map(|n| json!({"modelId":n.to_string(),"configOptions":[]}))
            .collect();
        let previous = json!({"modelOptions":models});
        let mut page = json!({"configOptions":[{"id":"model","type":"select","currentValue":"17"},{"id":"reasoning_effort"},{"id":"permission","category":"mode"}]});
        merge(&mut page, &previous, None).unwrap();
        assert_eq!(page["modelOptions"], previous["modelOptions"]);
        page["configOptions"][0]["currentValue"] = json!("new");
        merge(&mut page, &previous, None).unwrap();
        assert_eq!(page["modelOptions"].as_array().unwrap().len(), 128);
        assert_eq!(page["modelOptions"][0]["modelId"], "1");
        assert_eq!(
            page["modelOptions"][127],
            json!({"modelId":"new","configOptions":[{"id":"reasoning_effort"}]})
        );
    }
}
