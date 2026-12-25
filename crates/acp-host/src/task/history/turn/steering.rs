use super::*;

pub(in crate::task) const UNSENT: &str = "ACP_HOST_PROMPT_NOT_SUBMITTED";
const UNKNOWN: &str = "ACP_HOST_REQUEST_FAILED";

// 与共享协议 encodeURIComponent 的字节转义一致，重放时按同一消息 ID 核对引导。
fn component(value: &str) -> String {
    use std::fmt::Write;
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

pub(in crate::task) async fn steer(
    host: &Host,
    view: &views::View,
    scope: &Value,
    p: &Value,
    queued: Option<&str>,
    cancel: &CancellationToken,
) -> Result<Value, &'static str> {
    let active = view.running.as_ref().ok_or(UNSENT)?;
    let live = view
        .live
        .as_ref()
        .filter(|l| l.supports_steering())
        .ok_or(UNSENT)?;
    let task = p["taskId"].as_str().ok_or(UNSENT)?;
    let turn = active.projection.borrow().turn["id"]
        .as_str()
        .ok_or(UNSENT)?
        .to_owned();
    if active.project != scope["id"]
        || active.task != task
        || active.projection.borrow().background()
        || p.get("turnId").is_some_and(|v| *v != turn)
        || (queued.is_none() && p["turnId"] != turn)
        || active.interrupt.is_cancelled()
        || scope["runtimeWorkspaceRoots"]
            .as_array()
            .is_none_or(|a| a.len() != 1)
    {
        return Err(UNSENT);
    }
    let input = &p["input"];
    let text = validate_input(input, 0).ok_or(UNSENT)?;
    let row = metadata(host, scope, task, cancel).await.ok_or(UNSENT)?;
    if !live.bound_to(&row)
        || (!live.supports_images() && input["images"].as_array().is_some_and(|a| !a.is_empty()))
    {
        return Err(UNSENT);
    }
    authorized_directory(host, scope, Some(absolute(&row["cwd"]).ok_or(UNSENT)?))
        .await
        .ok_or(UNSENT)?;
    let key = p["idempotencyKey"]
        .as_str()
        .filter(|v| !v.trim().is_empty() && v.encode_utf16().count() <= 128);
    let id = match (queued, key) {
        (Some(q), _) => format!(
            "acp:message:user:steer:queue:{}:{}",
            component(&turn),
            component(q)
        ),
        (_, Some(k)) => format!(
            "acp:message:user:steer:direct:{}:{}",
            component(&turn),
            component(k)
        ),
        _ => format!("acp:message:user:{}", Uuid::new_v4()),
    };
    let (dir, _) = view.cache.as_ref().ok_or(UNSENT)?;
    let path = dir.clone();
    let name = task.to_owned();
    let source = input.clone();
    let staged = tokio::task::spawn_blocking(move || input::stage(&path, name, &source))
        .await
        .ok()
        .flatten()
        .ok_or(UNSENT)?;
    let mut item = json!({"id":id,"type":"message","role":"user","text":text});
    if !staged.files.is_empty() {
        item["attachments"] = Value::Array(staged.files);
    }
    if live.verify_route(host).await.is_err()
        || cancel.is_cancelled()
        || active.interrupt.is_cancelled()
        || active
            .projection
            .borrow()
            .items
            .check_steer(&item)
            .is_none()
    {
        staged.publication.rollback(staged.retained).await;
        return Err(UNSENT);
    }
    let result = live.steer(json!(staged.blocks)).await;
    if result == Some(false) {
        staged.publication.rollback(staged.retained).await;
        return Err(UNSENT);
    }
    // 未知结果可能已经交付了文件链接。保留独立副本，但只把明确 injected 的消息加入时间线。
    staged.publication.commit();
    if let Some(dir) = staged.retained {
        let _ = dir.keep();
    }
    if result.is_none() {
        return Err(UNKNOWN);
    }
    let mut projection = active.projection.borrow_mut();
    projection.items.steer(&item).ok_or(UNKNOWN)?;
    Events {
        host,
        project: &scope["id"],
        task,
        provider: &active.provider,
        id: turn,
    }
    .item("item.started", &item)
    .ok_or(UNKNOWN)?;
    if queued.is_none() {
        return Ok(Value::Null);
    }
    let mut reply = projection.turn.clone();
    reply["items"]
        .as_array_mut()
        .ok_or(UNKNOWN)?
        .extend(projection.items.values().cloned());
    public_titles(&mut reply).ok_or(UNKNOWN)?;
    Ok(reply)
}

// 首发和追加输入共享 512 KiB 的 JSON 正文预算。先按全文计算指纹，续文必须排在用户上传附件之后。
pub(super) fn split_users(turn: &mut Value, pending: &mut attachments::Pending) -> Option<()> {
    let mut remaining = 512 * 1024;
    for item in turn["items"].as_array_mut()? {
        if item["type"] != "message" || item["role"] != "user" {
            continue;
        }
        let text = item["text"].as_str()?;
        let size = serde_json::to_vec(text).ok()?.len() - 2;
        if size <= remaining {
            remaining -= size;
            continue;
        }
        let visible = replay::overflow::prefix(text, 256.min(remaining / 6));
        remaining -= serde_json::to_vec(visible).ok()?.len() - 2;
        let suffix = pending.text("用户消息续文.txt".into(), &text[visible.len()..])?;
        item["text"] = json!(visible);
        if item.get("attachments").is_none() {
            item["attachments"] = json!([]);
        }
        item["attachments"].as_array_mut()?.push(suffix);
    }
    Some(())
}
