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

pub(in crate::agents::connection) async fn read(client: &Client, thread: &str) -> Result<Value> {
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
    Ok(info)
}

// 新线程只读分页接口。老格式没有分页，必须向 CLI 请求一次完整历史。
pub(in crate::agents::connection) async fn turns(
    client: &Client,
    info: &Value,
    descending: bool,
    mut visit: impl AsyncFnMut(&Value) -> Result<bool>,
) -> Result<()> {
    let thread = id(&info["id"])?;
    if info["historyMode"] == "legacy" {
        let response = client
            .request(
                "thread/read",
                json!({"threadId":thread,"includeTurns":true}),
            )
            .await?;
        let source = &response["thread"];
        if id(&source["id"])? != thread || source["parentThreadId"] != info["parentThreadId"] {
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

struct History<'a> {
    client: &'a Client,
    root: &'a str,
    tx: ReplaySender,
    tree: children::Children,
    seen: BTreeSet<String>,
}
impl History<'_> {
    async fn children(&mut self, parent: &str, item: &Value, depth: usize) -> Result<()> {
        if depth >= 16 {
            return Ok(());
        }
        for mut update in subagents::activity(item, parent) {
            let child = id(&update["sessionId"])?.to_owned();
            if child == self.root || child == parent {
                continue;
            }
            let existing = self.tree.get(&child);
            if existing.is_none()
                && (item["type"] != "subAgentActivity" && item["tool"] != "spawnAgent"
                    || self.seen.len() >= 512
                    || !self.seen.insert(child.clone()))
            {
                continue;
            }
            // 历史里的工具参数可含任意线程 ID。只允许沿服务端核实的直接亲缘关系向下读取，
            // 已删除、不可读或属于其他父级的线程不能阻断父历史，也不能暴露其内容。
            let info = if existing.is_none() {
                let Ok(info) = read(self.client, &child).await else {
                    continue;
                };
                if info["parentThreadId"] != parent {
                    continue;
                }
                subagents::metadata(&mut update, &info);
                Some(info)
            } else {
                if existing.as_ref().is_some_and(|c| c["title"].is_string()) {
                    update.as_object_mut().unwrap().shift_remove("title");
                }
                None
            };
            let Some(card) = self.tree.route(self.root, parent, &update) else {
                continue;
            };
            if existing.as_ref() != Some(&card) {
                send(&self.tx, ReplayEvent::Child(card.clone(), Value::Null)).await?;
            }
            if let Some(info) = info {
                Box::pin(self.replay(&info, depth + 1)).await?;
            }
        }
        Ok(())
    }

    async fn replay(&mut self, info: &Value, depth: usize) -> Result<()> {
        let thread = id(&info["id"])?;
        let mut status = None;
        turns(self.client,info,false,async |turn|{
            // 其他客户端仍在写入时，不把半条输出当作已完成的历史持久化。
            if turn["status"]=="inProgress" {return Err(EXTERNAL_WRITER)}
            let items=turn["items"].as_array().ok_or(FAILED)?;
            for item in items{
                if item["type"]=="exitedReviewMode" && items.iter().any(|i|i["type"]=="agentMessage"){continue}
                for mut update in project(item,true)?{
                    let event=if thread==self.root{
                        if update["sessionUpdate"]=="user_message_chunk"{
                            update["nativeTurn"]=json!({"startedAt":turn["startedAt"],"completedAt":turn["completedAt"],"status":turn["status"]});
                        }
                        ReplayEvent::Update(update)
                    }else{
                        ReplayEvent::Child(self.tree.get(thread).ok_or(FAILED)?,update)
                    };
                    send(&self.tx,event).await?;
                }
                self.children(thread,item,depth).await?;
            }
            status=turn["status"].as_str().map(subagents::state);
            Ok(true)
        }).await?;
        if let Some(card) = self.tree.get(thread)
            && card["state"] != "idle"
        {
            let parent = id(&card["parentSessionId"])?;
            let mut update = subagents::announcement(thread);
            update["state"] = status.unwrap_or_else(|| subagents::state("unknown"));
            let done = self.tree.route(self.root, parent, &update).ok_or(FAILED)?;
            send(&self.tx, ReplayEvent::Child(done, Value::Null)).await?;
        }
        Ok(())
    }
}

pub(super) async fn load(client: &Client, thread: &str, tx: ReplaySender) -> Result<Value> {
    let info = read(client, thread).await?;
    let mut history = History {
        client,
        root: thread,
        tx,
        tree: Default::default(),
        seen: Default::default(),
    };
    send(&history.tx, ReplayEvent::Start).await?;
    history.replay(&info, 0).await?;
    send(&history.tx, ReplayEvent::End).await?;
    Ok(Value::Null)
}
