use crate::*;

pub async fn permission(
    cx: &Connection,
    id: &str,
    p: &Value,
    policy: &mut watch::Receiver<String>,
    cancel: &CancellationToken,
) -> Result<&'static str> {
    let always = !array(&p["always"]).is_empty();
    let mut options = vec![json!({"optionId":"once","kind":"allow_once","name":"允许一次"})];
    if always {
        options.push(json!({"optionId":"always","kind":"allow_always","name":"始终允许"}));
    }
    options.push(json!({"optionId":"reject","kind":"reject_once","name":"拒绝"}));
    let title = std::iter::once(string(&p["permission"])?)
        .chain(array(&p["patterns"]).iter().map(text))
        .collect::<Vec<_>>()
        .join(" ");
    loop {
        if cancel.is_cancelled() {
            return Ok("reject");
        }
        match policy.borrow_and_update().as_str() {
            "auto" | "never" => return Ok("once"),
            "ask" => {}
            _ => return Ok("reject"),
        }
        let request = UntypedMessage::new(
            "session/request_permission",
            json!({"sessionId":id,
            "toolCall":{"toolCallId":p["tool"]["callID"].as_str().unwrap_or(text(&p["id"])),"title":title},"options":options}),
        )?;
        // 丢弃未完成的 SDK 请求会向客户端发出 $/cancel_request。只对当前原生请求重新判断策略。
        let answer = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Ok("reject"),
            changed = policy.changed() => {
                if changed.is_err() { return Ok("reject"); }
                continue;
            },
            result = cx.send_request(request).block_task() => result.unwrap_or_default(),
        };
        let outcome = &answer["outcome"];
        return Ok(
            match (text(&outcome["outcome"]), text(&outcome["optionId"])) {
                ("selected", "once") => "once",
                ("selected", "always") if always => "always",
                _ => "reject",
            },
        );
    }
}

fn form(id: &str, questions: &[Value]) -> Value {
    let mut properties = json!({});
    let mut required = vec![];
    let mut messages = vec![];
    for (i, q) in questions.iter().enumerate() {
        let key = format!("question_{i}");
        let question = text(&q["question"]);
        let header = text(&q["header"]);
        messages.push(question);
        let choices: Vec<_> = array(&q["options"])
            .iter()
            .map(|o| json!({"const":o["label"],"title":o["label"],"description":o["description"]}))
            .collect();
        let mut field = if choices.is_empty() {
            json!({"type":"string","minLength":1})
        } else if q["multiple"] == true {
            json!({"type":"array","items":{"type":"string","anyOf":choices}})
        } else {
            json!({"type":"string","oneOf":choices})
        };
        field["title"] = json!(if question.is_empty() {
            header
        } else {
            question
        });
        if !header.is_empty() && header != question {
            field["description"] = json!(header);
        }
        properties[&key] = field;
        if choices.is_empty() || q["custom"] == false {
            required.push(key);
        } else {
            properties[format!("{key}_note")] = json!({"type":"string","maxLength":4000});
        }
    }
    json!({"sessionId":id,"mode":"form","message":messages.join("\n"),
        "requestedSchema":{"type":"object","properties":properties,"required":required}})
}

fn answers<'a>(questions: &[Value], fields: &'a Value) -> Vec<Vec<&'a str>> {
    questions
        .iter()
        .enumerate()
        .map(|(i, q)| {
            let key = format!("question_{i}");
            let multiple = q["multiple"] == true;
            let mut selected = match fields[&key].as_str() {
                Some(s) if multiple && array(&q["options"]).is_empty() => s.lines().collect(),
                Some(s) => vec![s],
                None => array(&fields[&key])
                    .iter()
                    .filter_map(Value::as_str)
                    .collect(),
            };
            let note = text(&fields[format!("{key}_note")]).trim();
            if q["custom"] != false && !note.is_empty() {
                if !multiple {
                    selected.clear();
                }
                if !selected.contains(&note) {
                    selected.push(note);
                }
            }
            selected
        })
        .collect()
}

pub async fn question(
    cx: &Connection,
    id: &str,
    p: &Value,
    enabled: bool,
    cancel: &CancellationToken,
) -> Result<(&'static str, Value)> {
    let questions = array(&p["questions"]);
    if enabled && !questions.is_empty() {
        let request = UntypedMessage::new("elicitation/create", form(id, questions))?;
        let result = tokio::select! {
            _ = cancel.cancelled() => Value::Null,
            result = cx.send_request(request).block_task() => result.unwrap_or_default(),
        };
        if result["action"] == "accept" && result["content"].is_object() {
            return Ok((
                "reply",
                json!({"answers":answers(questions,&result["content"])}),
            ));
        }
    }
    Ok(("reject", json!({})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_keeps_question_order_and_custom_answers() {
        let q = json!([{"header":"范围","question":"选哪些","multiple":true,"options":[{"label":"源码","description":"实现"}]},
            {"question":"时间","options":[{"label":"现在"}]},{"question":"必填","custom":false,"options":[]}]);
        let q = array(&q);
        let form = form("id", q);
        assert_eq!(form["requestedSchema"]["required"], json!(["question_2"]));
        assert_eq!(
            form["requestedSchema"]["properties"]["question_0"]["items"]["anyOf"][0]["description"],
            "实现"
        );
        let fields = json!({"question_0":["源码"],"question_0_note":"文档","question_1_note":"稍后","question_2":"测试","question_2_note":"忽略"});
        assert_eq!(
            answers(q, &fields),
            [vec!["源码", "文档"], vec!["稍后"], vec!["测试"]]
        );
    }
}
