use super::*;

// 断线后只能核对原提交。单独的入口不经过写入回执缓存，也不分配任务、占用键或读取上传。
pub async fn receipt(
    State(state): State<App>,
    Path(path): Path<HashMap<String, String>>,
    headers: HeaderMap,
    body: Input,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let key = key(&headers)?;
    let Json(input) = body.map_err(|_| invalid())?;
    if input["type"] != "acp-prompt" {
        return Err(invalid());
    }
    // 原请求可能仍在宿主投递中。等同键操作落盘，再按当前入口的权限核对任务和完整请求。
    let _delivery = mutations::lock_submission(&state, id, key).await;
    let stored = state
        .catalog
        .call("acp.submission.task", json!({"projectId":id,"key":key}))
        .await
        .map_err(|_| missing())?;
    let task = stored.as_str().ok_or_else(missing)?;
    let record = state
        .catalog
        .owned_task(id, task)
        .await
        .map_err(|_| missing())?;
    tasks::resolve_task(&state, &record).await?;
    let turn = replay(&state, &identity(id, task, key, &input))
        .await?
        .ok_or_else(missing)?;
    let checkpoint = state.streams.checkpoint(id).await;
    Ok(Json(response(
        &record,
        input.get("taskId").is_none(),
        turn,
        checkpoint,
    )?)
    .into_response())
}

pub(super) fn response(
    record: &Value,
    first: bool,
    turn: Value,
    checkpoint: Value,
) -> Result<Value, Response> {
    let mut result = json!({"taskId":record["id"],"turn":turn,"checkpoint":checkpoint});
    if first {
        result["createdTask"] =
            json!(codexly_service::local_catalog::sidebar::map_task(record).map_err(|_| invalid())?)
    }
    Ok(result)
}
