use super::*;

// 会话级通知不属于消息正文，也不能打断分块的引导消息。
pub(super) fn event(rx: &mut mpsc::Receiver<ReplayEvent>) -> Option<ReplayEvent> {
    loop {
        let event = rx.blocking_recv()?;
        if let ReplayEvent::Update(update) = &event
            && ((update["sessionUpdate"] == "tool_call_update"
                && update["_meta"]
                    .get("codexly.dev/commandOutputDelta")
                    .is_some())
                || matches!(
                    update["sessionUpdate"].as_str(),
                    Some(
                        "notice"
                            | "cursor_update"
                            | "session_info_update"
                            | "usage_update"
                            | "plan"
                            | "plan_update"
                            | "plan_removed"
                            | "available_commands_update"
                            | "config_option_update"
                            | "current_mode_update"
                    )
                ))
        {
            continue;
        }
        return Some(event);
    }
}

pub(super) fn consume(
    dir: &Path,
    message: &Value,
    first: &Value,
    id: &str,
    rx: &mut mpsc::Receiver<ReplayEvent>,
) -> Option<ReplayEvent> {
    let mut echoed = String::new();
    append(&mut echoed, &first["content"])?;
    loop {
        let next = event(rx)?;
        if let ReplayEvent::Update(update) = &next
            && update["sessionUpdate"] == "user_message_chunk"
            && update["messageId"] == id
        {
            append(&mut echoed, &update["content"])?;
            continue;
        }
        // 无法确认时中止本次换代，避免把独立问题吞进已有回合或丢失本地引导。
        verify(dir, message, &echoed)?;
        return Some(next);
    }
}

fn append(text: &mut String, block: &Value) -> Option<()> {
    match block["type"].as_str()? {
        "text" => text.push_str(block["text"].as_str()?),
        "image" => text.push_str("[图片]"),
        "audio" => text.push_str("[音频]"),
        "resource" => text.push_str(block["resource"]["text"].as_str().unwrap_or("[资源]")),
        "resource_link" => text.push_str(&format!(
            "[{}]({})",
            block["name"].as_str()?,
            block["uri"].as_str()?
        )),
        _ => return None,
    }
    (text.len() <= TURN).then_some(())
}

fn verify(dir: &Path, message: &Value, echoed: &str) -> Option<()> {
    if echoed.is_empty() {
        return None;
    }
    let key = dir.file_name()?.to_str()?;
    let mut rest = echoed.strip_prefix(message["text"].as_str()?)?;
    let mut files = match message.get("attachments") {
        Some(value) => value.as_array()?.as_slice(),
        None => &[],
    };
    // 自动续文没有文件名。上传文本按发送顺序展开，必须通过本任务的引用与摘要校验。
    if let Some((last, others)) = files.split_last()
        && last["kind"] == "text"
        && last["name"] == "用户消息续文.txt"
        && let Some(suffix) = attachments::continuation(dir, key, last, TURN)
    {
        rest = rest.strip_prefix(&suffix)?;
        files = others;
    }
    if rest.is_empty() {
        return Some(());
    }
    for file in files.iter().filter(|v| v["kind"] == "text") {
        rest = rest
            .strip_prefix(file["name"].as_str()?)?
            .strip_prefix('\n')?;
        let body = attachments::uploaded_text(dir, key, file, rest.len())?;
        rest = rest.strip_prefix(&body)?;
    }
    for file in files.iter().filter(|v| v["kind"] != "text") {
        if file["kind"] == "image"
            && let Some(tail) = rest.strip_prefix("[图片]")
        {
            rest = tail;
            continue;
        }
        // 文件 URI 只用于核对回显边界，绝不访问它指向的路径。
        let name = file["name"].as_str()?;
        let link = rest
            .strip_prefix(&format!("[{name}](file://"))
            .or_else(|| rest.strip_prefix(&format!("[@{name}](file://")))?;
        rest = link.split_once(')')?.1;
    }
    rest.is_empty().then_some(())
}

pub(super) fn continuation(dir: &Path, old: &Value, incoming: &Value) -> bool {
    fn user(turn: &Value) -> Option<&Value> {
        turn["items"]
            .as_array()?
            .iter()
            .find(|v| v["type"] == "message" && v["role"] == "user")
    }
    let (Some(original), Some(echo)) = (user(old), user(incoming)) else {
        return false;
    };
    original["attachments"].as_array().is_some_and(|files| {
        files.iter().any(|file| {
            file["continuationSourceTaskId"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        })
    }) && echo["text"] != original["text"]
        && echo["text"]
            .as_str()
            .is_some_and(|text| verify(dir, original, text).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_steering_checks_continuation_media_order_and_trailing_text() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(encode_lower_hex(Sha256::digest(b"task")));
        fs::create_dir(&dir).unwrap();
        let mut pending = attachments::Pending::new(&dir, "task".into());
        let suffix = pending.text("用户消息续文.txt".into(), "后半段").unwrap();
        pending.publish(false).unwrap().commit();
        let message = json!({"text":"前半段","attachments":[
            {"kind":"image","name":"图.png"},{"kind":"file","name":"备注.md"},suffix
        ]});
        let echo = "前半段后半段[图片][@备注.md](file:///unused)";
        assert!(verify(&dir, &message, echo).is_some());
        for invalid in [
            "前半段",
            "前半段后半段[@备注.md](file:///unused)[图片]",
            "前半段后半段[图片][@备注.md](https://example.com)",
            &format!("{echo}额外内容"),
        ] {
            assert!(verify(&dir, &message, invalid).is_none());
        }
    }
}
