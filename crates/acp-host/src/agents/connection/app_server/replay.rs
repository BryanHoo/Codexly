//! 只读历史不恢复写会话。分页完整消费后才发出发布标记，取消或损坏时由任务层丢弃暂存文件。
use super::*;
use codex::items::{id, project};

async fn send(tx: &ReplaySender, event: ReplayEvent) -> Result<()> {
    tx.send(event).await.map_err(|_| FAILED)
}

fn next_cursor(page: &Value, seen: &mut BTreeSet<String>) -> Result<Option<String>> {
    if page["nextCursor"].is_null() {
        return Ok(None);
    }
    let cursor = page["nextCursor"]
        .as_str()
        .filter(|s| s.len() <= 16384)
        .ok_or(FAILED)?;
    if seen.len() >= 10000 || !seen.insert(cursor.to_owned()) {
        return Err(FAILED);
    }
    Ok(Some(cursor.to_owned()))
}

// 新线程只读分页接口。老格式没有分页，必须向 CLI 请求一次完整历史。
pub(in crate::agents::connection) async fn turns(
    client: &Client,
    thread: &str,
    descending: bool,
    mut visit: impl AsyncFnMut(&Value) -> Result<bool>,
) -> Result<()> {
    let mut meta = timeout(
        Duration::from_secs(30),
        client.call(
            "thread/read",
            json!({"threadId":thread,"includeTurns":false}),
        ),
    )
    .await
    .map_err(|_| FAILED)??;
    if meta["error"]["code"] == -32600
        && meta["error"]["message"] == format!("thread not loaded: {thread}")
    {
        return Err(settings::MISSING);
    }
    let info = meta["result"]["thread"].take();
    if id(&info["id"])? != thread {
        return Err(FAILED);
    }
    if info["historyMode"] == "legacy" {
        let response = client
            .request(
                "thread/read",
                json!({"threadId":thread,"includeTurns":true}),
            )
            .await?;
        let source = &response["thread"];
        if id(&source["id"])? != thread {
            return Err(FAILED);
        }
        let mut turns = source["turns"].as_array().ok_or(FAILED)?.iter();
        while let Some(turn) = if descending {
            turns.next_back()
        } else {
            turns.next()
        } {
            if !visit(turn).await? {
                break;
            }
        }
        return Ok(());
    }
    let mut params = json!({"threadId":thread,"itemsView":"full","sortDirection":if descending{"desc"}else{"asc"},"limit":8});
    let mut seen = BTreeSet::new();
    loop {
        let page = client.request("thread/turns/list", params.clone()).await?;
        for turn in page["data"].as_array().ok_or(FAILED)? {
            if !turn["itemsView"].is_null() && turn["itemsView"] != "full" {
                return Err(FAILED);
            }
            id(&turn["id"])?;
            if !visit(turn).await? {
                return Ok(());
            }
        }
        let Some(cursor) = next_cursor(&page, &mut seen)? else {
            break;
        };
        params["cursor"] = Value::String(cursor);
    }
    Ok(())
}

pub(super) async fn load(client: &Client, thread: &str, tx: ReplaySender) -> Result<Value> {
    send(&tx, ReplayEvent::Start).await?;
    turns(client, thread, false, async |turn| {
        // 其他客户端仍在写入时，不把半条输出当作已完成的历史持久化。
        if turn["status"] == "inProgress" {
            return Err(EXTERNAL_WRITER);
        }
        let items = turn["items"].as_array().ok_or(FAILED)?;
        for item in items {
            if item["type"] == "exitedReviewMode"
                && items.iter().any(|i| i["type"] == "agentMessage")
            {
                continue;
            }
            for mut update in project(item, true)? {
                if update["sessionUpdate"] == "user_message_chunk" {
                    update["nativeTurn"] = json!({
                        "startedAt":turn["startedAt"],"completedAt":turn["completedAt"],
                        "status":turn["status"]
                    });
                }
                send(&tx, ReplayEvent::Update(update)).await?;
            }
        }
        Ok(true)
    })
    .await?;
    send(&tx, ReplayEvent::End).await?;
    Ok(Value::Null)
}
