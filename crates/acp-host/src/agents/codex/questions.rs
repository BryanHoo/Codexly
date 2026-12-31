//! 异步问题来自已完成的助手消息，没有可回复的服务端请求 ID。用户仍可在原回合运行时回答。
use super::*;
use tokio::sync::mpsc;

const OPEN: &str = "<send_user_message_question_reply>";
const CLOSE: &str = "</send_user_message_question_reply>";

struct Reply(mpsc::Sender<String>);

impl InteractionReply for Reply {
    fn cancelled(&self) -> bool {
        self.0.is_closed()
    }
    fn respond(self: Box<Self>, value: Value) -> Result<()> {
        // 关闭或回合结束只撤下卡片，绝不能隐式发送一条新消息。
        if let Value::String(text) = value {
            self.0.try_send(text).map_err(|_| FAILED)?;
        }
        Ok(())
    }
    fn invalid(self: Box<Self>) {}
}

fn view(item: &Value) -> Option<Value> {
    let mut fields = Vec::new();
    let questions = item["questions"].as_array()?;
    if !(1..=64).contains(&questions.len())
        || serde_json::to_vec(questions).ok()?.len() > 128 * 1024
    {
        return None;
    }
    for (index, q) in questions.iter().enumerate() {
        let key = format!("question_{index}");
        let title = q["title"].as_str().filter(|s| !s.trim().is_empty())?;
        let mut input = json!({"id":key,"type":"string","title":title,"description":null,"defaultValue":null,"required":true,"format":null,"minLength":1,"maxLength":4000});
        if !q["options"].is_null() {
            let mut options = Vec::new();
            let mut seen = BTreeSet::new();
            for label in q["options"].as_array()? {
                let value = label
                    .as_str()
                    .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 4000)?;
                if seen.insert(value) {
                    options.push(json!({"label":label,"value":label}));
                }
            }
            if !options.is_empty() {
                fields.push(json!({"id":key,"type":"select","title":title,"description":null,"defaultValue":null,"required":false,"options":options}));
                input["id"] = json!(format!("{key}_note"));
                input["required"] = json!(false);
            }
        }
        fields.push(input);
    }
    Some(
        json!({"itemId":format!("acp:elicitation:{}",items::id(&item["id"]).ok()?),"type":"mcp_elicitation",
        "serverName":"Codex","message":"Codex","mode":"form","codexAsyncQuestion":true,"fields":fields}),
    )
}

pub(in crate::agents) async fn ask(
    item: &Value,
    prompt: &Prompt,
    answers: &mpsc::Sender<String>,
) -> Result<()> {
    let Some(form) = view(item) else {
        return Ok(());
    };
    let original = json!({"id":item["id"],"questions":item["questions"]});
    prompt
        .output
        .send(PromptEvent::Interaction(
            form,
            None,
            Interaction::Codex(original),
            Box::new(Reply(answers.clone())),
        ))
        .await
        .map_err(|_| FAILED)
}

pub(super) fn answer(item: &Value, resolution: &Value) -> Option<Value> {
    let content = resolution.get("content")?;
    match resolution["action"].as_str()? {
        "accept" => (),
        "cancel" | "decline" if content.is_null() => return Some(Value::Null),
        _ => return None,
    }
    let supplied = content.as_object()?;
    let questions = item["questions"].as_array()?;
    if supplied.len() != questions.len() {
        return None;
    }
    let mut replies = Vec::new();
    for (index, q) in questions.iter().enumerate() {
        let key = format!("question_{index}");
        let options = q["options"].as_array().filter(|v| !v.is_empty());
        // 表单只携带选项或自填答案。问题、顺序和原生消息 ID 均从宿主保存的原件取得。
        let answer = match (
            options,
            supplied.get(&key),
            supplied.get(&format!("{key}_note")),
        ) {
            (Some(choices), Some(value), None) if choices.contains(value) => value,
            (Some(_), None, Some(note)) => note,
            (None, Some(text), None) => text,
            _ => return None,
        }
        .as_str()?
        .trim();
        if answer.is_empty() || answer.encode_utf16().count() > 4000 {
            return None;
        }
        let title = q["title"]
            .as_str()?
            .chars()
            .take(512)
            .collect::<String>()
            .replace(['\r', '\n'], " ");
        replies.push(json!({"questionItemId":json!(["request_user_input_async",item["id"],index]).to_string(),"question":title,"answer":answer}));
    }
    let body = serde_json::to_string(&replies).ok()?;
    (body.len() <= 512 * 1024).then(|| Value::String(format!("{OPEN}\n{body}\n{CLOSE}")))
}

// 原生引导和同线程续发都会回显用户消息。只识别完整的问答结构，普通输入（包括含标记的示例）仍按原文展示。
// 问答是一次工具交互。按用户首发处理会在冷重放时多拆出一个回合，破坏分支和回退边界。
pub(super) fn history(item: &Value) -> Option<Value> {
    let mut output = String::new();
    for block in item["content"].as_array()? {
        if block["type"] != "text" {
            return None;
        }
        let body = block["text"]
            .as_str()?
            .trim()
            .strip_prefix(OPEN)?
            .strip_suffix(CLOSE)?;
        if body.len() > 512 * 1024 + 2 {
            return None;
        }
        let replies: Vec<Value> = serde_json::from_str(body).ok()?;
        if replies.is_empty() {
            return None;
        }
        for reply in replies {
            let (kind, message, _): (String, String, usize) =
                serde_json::from_str(reply["questionItemId"].as_str()?).ok()?;
            if kind != "request_user_input_async"
                || message.is_empty()
                || reply.as_object()?.len() != 3
            {
                return None;
            }
            let question = reply["question"].as_str()?;
            let answer = reply["answer"].as_str()?;
            if !output.is_empty() {
                output.push_str("\n\n")
            }
            output.push_str(&format!("> {question}\n\n{answer}"));
        }
    }
    (!output.is_empty()).then(||json!({"sessionUpdate":"tool_call","toolCallId":item["id"],"title":"request_user_input_async","status":"completed","rawOutput":output}))
}
