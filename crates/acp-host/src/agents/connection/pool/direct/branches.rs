//! 原生分支和回退只接受完整回合的边界。不能用可见位置或回合数量推断原生线程中的位置。
use super::*;
use crate::agents::settings::app_server as options;
use app_server::replay;

fn reply(turn: &Value, key: &str) -> bool {
    turn["items"]
        .as_array()
        .and_then(|v| v.last())
        .is_some_and(|v| {
            v["id"] == key && matches!(v["type"].as_str(), Some("agentMessage" | "plan"))
        })
}

async fn fork_turn(client: &Client, source: &str, anchor: &str) -> Result<String> {
    let info = replay::read(client, source).await?;
    let mut target = None;
    replay::turns(client, &info, true, async |turn| {
        if reply(turn, anchor) {
            // 某些供应商会复用消息 ID，无法唯一识别时禁止静默复制后面的内容。
            if target.is_some() || turn["status"] != "completed" {
                return Err(FAILED);
            }
            target = Some(id(&turn["id"])?.to_owned());
        }
        Ok(true)
    })
    .await?;
    target.ok_or(FAILED)
}

impl Server {
    pub(super) async fn fork(&self, fork: &Fork, cwd: &Path, roots: Vec<PathBuf>) -> Result<Value> {
        let mut params = self.params(cwd, settings::verified_roots(roots).await?);
        params["threadId"] = json!(fork.source);
        params["excludeTurns"] = json!(true);
        params["deferGoalContinuation"] = json!(true);
        options::permissions(&mut params, &fork.mode)?;
        if let Some((anchor, full)) = &fork.point {
            if !full {
                return Err(FAILED);
            }
            let target = tokio::select! {
                biased;
                _=fork.cancel.cancelled()=>return Err(FAILED),
                result=timeout(Duration::from_secs(120),fork_turn(&self.client,&fork.source,anchor))=>result.map_err(|_|FAILED)??,
            };
            params["lastTurnId"] = json!(target);
        }
        if fork.cancel.is_cancelled() {
            return Err(FAILED);
        }
        let mut frame = timeout(
            Duration::from_secs(120),
            self.client.call("thread/fork", params),
        )
        .await
        .map_err(|_| FAILED)??;
        let opened = frame["result"].take();
        let thread = &opened["thread"];
        if id(&thread["id"])? == fork.source
            || thread["forkedFromId"]
                .as_str()
                .is_some_and(|s| s != fork.source)
        {
            return Err(FAILED);
        }
        Ok(opened)
    }
}

async fn boundary(client: &Client, thread: &str, point: &cursors::Point) -> Result<Option<String>> {
    let info = replay::read(client, thread).await?;
    if info["historyMode"] != "paginated"
        || info["ephemeral"] == true
        || info["status"]["type"] != "idle"
    {
        return Ok(None);
    }
    let mut latest = None;
    let mut matched = false;
    replay::turns(client, &info, true, async |turn| {
        if latest.is_some() {
            matched = point.after.as_deref().is_some_and(|key| reply(turn, key));
            return Ok(false);
        }
        if turn["status"] == "inProgress" {
            return Ok(false);
        }
        latest = Some(id(&turn["id"])?.to_owned());
        if let Some(key) = &point.user {
            matched = turn["items"]
                .as_array()
                .ok_or(FAILED)?
                .iter()
                .find(|i| i["type"] == "userMessage")
                .is_some_and(|i| i["id"] == *key);
            return Ok(false);
        }
        Ok(point.after.is_some())
    })
    .await?;
    if !matched {
        return Ok(None);
    }
    // 已经退到后台的终端仍可能改动工作区，绝不替用户杀掉它来完成回退。
    let page = client
        .request(
            "thread/backgroundTerminals/list",
            json!({"threadId":thread,"limit":1}),
        )
        .await?;
    if !page["data"].as_array().is_some_and(Vec::is_empty) || !page["nextCursor"].is_null() {
        return Ok(None);
    }
    Ok(latest)
}

impl Thread<'_> {
    pub(super) async fn rewind(&mut self, point: cursors::Point) -> Result<Value> {
        let client = &self.server.client;
        let thread = &self.inbox.id;
        let idle = || {
            self.updates
                .lock()
                .is_ok_and(|u| !u.goal.active() && !u.rewind.working)
        };
        if !idle() {
            return Ok(json!(false));
        }
        // 查询阶段的失败可以确认没有执行写入。发出 revert 后结果不明则保留本地待重放标记。
        let Ok(Some(target)) = boundary(client, thread, &point).await else {
            return Ok(json!(false));
        };
        if !idle() || !self.inbox.events.is_empty() {
            return Ok(json!(false));
        }
        let frame = timeout(
            Duration::from_secs(30),
            client.call(
                "thread/revert",
                json!({"threadId":thread,"beforeTurnId":target}),
            ),
        )
        .await
        .map_err(|_| FAILED)??;
        if matches!(frame["error"]["code"].as_i64(), Some(-32601 | -32602)) {
            return Ok(json!(false));
        }
        if frame["result"]["thread"]["id"] != *thread {
            return Err(FAILED);
        }
        // 通知可能先于响应到达，必须消费自己的通知，避免随后把新发布的本地历史再次标脏。
        let confirmed = async {
            while let Some(f) = self.inbox.events.recv().await {
                let msg = &f.message;
                if msg["method"] == "thread/reverted"
                    && msg["params"]["threadId"] == self.inbox.id
                    && msg.get("id").is_none()
                {
                    return Ok(Value::Bool(true));
                }
                self.idle(msg).await?;
            }
            Err(FAILED)
        };
        timeout(Duration::from_secs(5), confirmed)
            .await
            .map_err(|_| FAILED)?
    }

    pub(super) fn reverted(&self, msg: &Value) -> Result<bool> {
        if msg["method"] != "thread/reverted"
            || msg.get("id").is_some()
            || msg["params"]["threadId"] != self.inbox.id
        {
            return Ok(false);
        }
        let state = self.updates.lock().map_err(|_| FAILED)?;
        if let Some(tx) = &state.rewound {
            tx.send_replace(Value::Null);
        }
        Ok(true)
    }
}
