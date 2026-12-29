use super::{CatalogError, db_error, string};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::sync::OnceLock;

pub fn contract() -> Result<&'static Value, CatalogError> {
    static CONTRACT: OnceLock<Result<Value, serde_json::Error>> = OnceLock::new();
    CONTRACT
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../../packages/protocol/src/application-preferences-sql.json"
            ))
        })
        .as_ref()
        .map_err(|_| CatalogError::InvalidMessage)
}
pub(super) fn initialize(db: &Connection) -> Result<(), CatalogError> {
    db.execute_batch(string(contract()?, "schema")?)
        .map_err(db_error)
}
fn text(v: &Value, min: usize, max: usize) -> bool {
    v.as_str().is_some_and(|s| {
        let n = s.encode_utf16().take(max + 1).count();
        n >= min && n <= max
    })
}
pub fn valid_open_app(value: &Value) -> bool {
    value.is_null()
        || matches!(
            value.as_str(),
            Some(
                "iterm2"
                    | "visual-studio-code"
                    | "zed"
                    | "windsurf"
                    | "finder"
                    | "terminal"
                    | "ghostty"
                    | "xcode"
                    | "android-studio"
                    | "file-manager"
                    | "gnome-terminal"
                    | "konsole"
                    | "xfce-terminal"
                    | "explorer"
                    | "windows-terminal"
                    | "command-prompt"
            )
        )
}
fn valid_field(key: &str, value: &Value, prompt_limit: usize) -> bool {
    match key {
        "defaultAgent" => value.as_str().is_some_and(crate::valid_agent_engine),
        "globalInstructions" => contract()
            .ok()
            .and_then(|c| c["legacyInstructions"]["maxLength"].as_u64())
            .is_some_and(|max| text(value, 0, max as usize)),
        "defaultModel" => value.is_null() || text(value, 1, 16384),
        "commitMessagePrompt" | "taskTitlePrompt" | "promptOptimizationPrompt" => {
            text(value, 0, prompt_limit)
        }
        "defaultOpenAppId" => valid_open_app(value),
        "followUpBehavior" => matches!(value.as_str(), Some("queue" | "steer")),
        "pet" => value.as_object().is_some_and(|v| {
            v.len() == 2
                && value["enabled"].is_boolean()
                && v.contains_key("selectedPetId")
                && (value["selectedPetId"].is_null() || text(&value["selectedPetId"], 0, 16384))
                && (value["enabled"] == false || text(&value["selectedPetId"], 1, 16384))
        }),
        _ => {
            contract().is_ok_and(|c| c["generationDefaults"].get(key).is_some())
                && value.is_boolean()
        }
    }
}
pub fn encode(value: &Value, partial: bool) -> Result<String, CatalogError> {
    let object = value.as_object().ok_or(CatalogError::InvalidMessage)?;
    let defaults = contract()?["defaults"]
        .as_object()
        .ok_or(CatalogError::InvalidMessage)?;
    let prompt_limit = contract()?["generationPromptMaxLength"]
        .as_u64()
        .ok_or(CatalogError::InvalidMessage)? as usize;
    if object.is_empty()
        || (!partial && !defaults.keys().all(|key| object.contains_key(key)))
        || !object.iter().all(|(k, v)| valid_field(k, v, prompt_limit))
        || (partial && object.contains_key("defaultAgent") != object.contains_key("defaultModel"))
    {
        return Err(CatalogError::InvalidMessage);
    }
    let text = serde_json::to_string(value).map_err(|_| CatalogError::InvalidMessage)?;
    if text.len() > 262144 {
        return Err(CatalogError::InvalidMessage);
    }
    Ok(text)
}
fn read(db: &Connection) -> Result<Value, CatalogError> {
    let text: Option<String> = db
        .query_row(string(contract()?, "read")?, [], |row| row.get(0))
        .optional()
        .map_err(db_error)?;
    let Some(text) = text else {
        return Ok(Value::Null);
    };
    decode_stored(serde_json::from_str(&text).map_err(|_| CatalogError::InvalidMessage)?)
}

/// 默认引擎失效不能阻止用户修改其他偏好，也不能自动把生成请求转交给另一引擎。
/// 仅处理落盘选择，写入仍需通过完整校验，读取本身不改写原文件或数据库。
pub fn decode_stored(mut value: Value) -> Result<Value, CatalogError> {
    let unavailable = value["defaultAgent"].as_str().is_some_and(|id| {
        !id.is_empty()
            && id.len() <= 100
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !crate::valid_agent_engine(id)
    });
    if unavailable {
        value["defaultAgent"] = contract()?["defaults"]["defaultAgent"].clone();
    }
    // 其他字段损坏时仍然报错，防止后续保存覆盖原快照。
    encode(&value, false)?;
    if unavailable {
        value["defaultModel"] = Value::Null;
        for key in contract()?["generationDefaults"]
            .as_object()
            .ok_or(CatalogError::InvalidMessage)?
            .keys()
        {
            value[key] = Value::Bool(false);
        }
    }
    Ok(value)
}
pub(super) fn execute(db: &mut Connection, op: &str, input: &Value) -> Result<Value, CatalogError> {
    if op == "app.preferences.read" {
        return read(db);
    }
    let importing = op == "app.preferences.importInstructions";
    if !importing {
        encode(&input["changes"], true)?;
    }
    // 先锁后读；与 Node Worker 的 immediate 事务保证同机跨端字段合并。
    let transaction = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let mut current = read(&transaction)?;
    // 空字符串也是用户已保存的值，禁止并发导入重新填充。
    if importing && current.get("globalInstructions").is_some() {
        return Ok(Value::Null);
    }
    if current.is_null() {
        encode(&input["baseline"], false)?;
        current = input["baseline"].clone();
    }
    if importing {
        current["globalInstructions"] = input["content"].clone();
    } else {
        let changes = input["changes"]
            .as_object()
            .ok_or(CatalogError::InvalidMessage)?;
        for (key, value) in changes {
            current[key] = value.clone();
        }
    }
    let text = encode(&current, false)?;
    transaction
        .execute(string(contract()?, "write")?, [text])
        .map_err(db_error)?;
    transaction.commit().map_err(db_error)?;
    if importing {
        Ok(Value::Null)
    } else {
        Ok(current)
    }
}
