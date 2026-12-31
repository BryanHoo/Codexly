use super::*;
use tokio::sync::{Mutex, MutexGuard};

const BLOCKED: &str = "TURN_NOT_RUNNING";
const UNKNOWN: &str = "SUBMISSION_OUTCOME_UNKNOWN";
const FAILED: &str = "ACP_HOST_REQUEST_FAILED";

pub(in crate::task) struct Delivery {
    row: Value,
    reply: Option<(i64, Value)>,
    manual: bool,
    steer: bool,
}

impl Delivery {
    // false 是事务明确拒绝，None 表示回执丢失，不能据此认定领取失败。
    async fn execution(&self, host: &Host, state: Value) -> Option<bool> {
        let r = &self.row;
        let payload = json!({
            "action":"execution","projectId":r["projectId"],"taskId":r["taskId"],
            "id":r["id"],"input":r["input"],"expectedRevision":r["revision"].as_u64().unwrap_or(1),"automatic":!self.manual,"execution":state
        });
        host.call("acp.queue", payload).await?.as_bool()
    }

    async fn respond(&mut self, host: &Host, error: Option<&str>) {
        if let Some((id, reply)) = self.reply.take() {
            // 成功回执可包含完整队列页，不能在目录操作完成后直接挤占控制请求的余量。
            if error.is_none() {
                host.wait_output().await;
            } else {
                host.wait_reply().await;
            }
            let _ = host.respond(
                id,
                match error {
                    Some(code) => Err(code),
                    None => Ok(&reply),
                },
            );
        }
    }

    async fn finish(&mut self, host: &Host, turn: &Value, provider: &Value) -> Option<()> {
        let r = &self.row;
        let project = &r["projectId"];
        let task = r["taskId"].as_str()?;
        if !self
            .execution(host, json!({"state":"started","turn":turn}))
            .await?
            || host
                .call(
                    "acp.queue",
                    json!({"action":"delete","projectId":project,"taskId":task,"id":r["id"]}),
                )
                .await?
                != true
        {
            return None;
        }
        changed_event(host, project, task, provider)?;
        if !r["input"]["attachments"].as_array()?.is_empty() {
            reconcile(host, project, task).await;
        }
        if let Some((_, reply)) = &mut self.reply {
            if self.steer {
                *reply = json!({"taskId":task,"turnId":turn["id"],"status":"accepted"});
                return Some(());
            }
            if self.manual {
                reply["taskId"] = json!(task);
                reply["turn"] = turn.clone();
            }
            reply["queue"]["data"]
                .as_array_mut()?
                .retain(|v| v["id"] != r["id"]);
        }
        Some(())
    }

    pub(in crate::task::history) async fn accept(
        &mut self,
        host: &Host,
        turn: &Value,
        provider: &Value,
    ) {
        let failed = self.finish(host, turn, provider).await.is_none();
        // 新增和删除已经提交，自动续发的故障不能诱导调用方再次执行原写入。
        self.respond(host, (failed && self.manual).then_some(UNKNOWN))
            .await;
    }
}

fn select(rows: &mut Value, p: &Value) -> Result<Value, &'static str> {
    if p.as_object().ok_or(FAILED)?.keys().any(|k| {
        !matches!(
            k.as_str(),
            "taskId" | "queuedSubmissionId" | "expectedTurnId" | "expectedRevision"
        )
    }) || p
        .get("expectedTurnId")
        .is_some_and(|v| nonempty(v).is_none_or(|s| s.chars().count() > 128))
        || p.get("queuedSubmissionId")
            .is_some_and(|v| nonempty(v).is_none())
    {
        return Err(FAILED);
    }
    let items = rows.as_array_mut().ok_or(FAILED)?;
    let i = items
        .iter()
        .position(|r| p.get("queuedSubmissionId").is_none_or(|id| *id == r["id"]))
        .ok_or("TASK_NOT_FOUND")?;
    if p.get("expectedRevision")
        .is_some_and(|v| v.as_u64() != Some(items[i]["revision"].as_u64().unwrap_or(1)))
    {
        return Err("QUEUE_CHANGED");
    }
    if items[..=i].iter().any(|r| r["status"] == "editing") {
        return Err(BLOCKED);
    }
    Ok(items[i].take())
}

// 普通回合与出队回合共用同一个视图锁。只在上一回合提交历史并释放写锁后领取下一条。
pub(in crate::task) async fn run<'a>(
    host: &Host,
    entry: &'a Mutex<views::View>,
    guard: &mut Option<MutexGuard<'a, views::View>>,
    message: &Value,
    mut initial: Value,
    cancel: &CancellationToken,
) -> Option<Value> {
    let scope = &message["scope"];
    let project = &scope["id"];
    let p = &message["params"];
    let id = p["taskId"].as_str()?;
    let method = message["method"].as_str()?;
    let steer = method == "turn.steer";
    let normalized;
    let p = if steer {
        let turn = nonempty(&p["turnId"])?;
        normalized =
            json!({"taskId":id,"queuedSubmissionId":p["queuedSubmissionId"],"expectedTurnId":turn});
        &normalized
    } else {
        p
    };
    let mut terminal = Value::Null;
    let mut delivery = Delivery {
        row: Value::Null,
        reply: None,
        manual: steer || method == "queue.start",
        steer,
    };
    if steer || method.starts_with("queue.") {
        // 重放也由 Delivery 生成带请求 ID 的响应；不能把业务快照当成独立事件发给客户端。
        let replay = method == "queue.add"
            && initial
                .as_object_mut()?
                .shift_remove("queueReplay")
                .is_some();
        let resume = !replay
            && (delivery.manual
                || method == "queue.add"
                || initial["deleted"] == true
                || initial["queuedSubmission"]["status"] == "queued");
        delivery.reply = Some((message["id"].as_i64()?, initial));
        if !resume {
            delivery.respond(host, None).await;
            return Some(Value::Null);
        }
    } else {
        terminal = initial;
    }
    let fresh = CancellationToken::new();
    loop {
        let manual = delivery.manual;
        let error = manual.then_some(BLOCKED);
        if !terminal.is_null() && terminal["event"]["type"] != "turn.completed" {
            break;
        }
        let view = guard.as_ref()?;
        if (view.running.is_some() && !manual)
            || view.live.as_ref().is_some_and(|l| l.background.busy())
            || host.views.is_closing(project.as_str()?)
        {
            delivery.respond(host, error).await;
            break;
        }
        let action = if manual { "list" } else { "next" };
        let lookup = json!({"action":action,"projectId":project,"taskId":id});
        let Some(mut rows) = host.call("acp.queue", lookup.clone()).await else {
            delivery.respond(host, manual.then_some(FAILED)).await;
            break;
        };
        if rows.get("legacy").is_some() {
            // 普通发送也可能是重启后的首次访问。旧队列必须先经过相同的归属校验和迁移。
            if request(host, "queue.list", scope, p, id, &fresh)
                .await
                .is_none()
            {
                break;
            }
            let Some(next) = host.call("acp.queue", lookup).await else {
                break;
            };
            rows = next;
        }
        let selected = if manual {
            match select(&mut rows, p) {
                Ok(row) => row,
                Err(code) => {
                    delivery.respond(host, Some(code)).await;
                    break;
                }
            }
        } else {
            rows
        };
        if selected.is_null() {
            break;
        }
        let mut batch = Value::Array(vec![selected]);
        if records(&batch, project.as_str()?, id).is_none() {
            delivery.respond(host, manual.then_some(FAILED)).await;
            break;
        }
        delivery.row = batch[0].take();
        let row = &delivery.row;
        if row["execution"]["state"] == "started" {
            let turn = row["execution"]["turn"].clone();
            let Some(task) = metadata(host, scope, id, &fresh).await else {
                break;
            };
            delivery.accept(host, &turn, &task["provider"]).await;
            break;
        }
        if row.get("execution").is_some() {
            delivery
                .respond(
                    host,
                    (manual || method == "queue.update").then_some(UNKNOWN),
                )
                .await;
            break;
        }
        if row["status"] != "queued"
            || (manual
                && ((p.get("expectedTurnId").is_some() && view.running.is_none())
                    || cancel.is_cancelled()))
        {
            delivery.respond(host, error).await;
            break;
        }
        if !row["input"]["skills"].as_array()?.is_empty() {
            delivery.respond(host, error).await;
            break;
        }
        let Some(input) = media::resolve(host, row).await else {
            delivery
                .respond(host, manual.then_some("ATTACHMENT_NOT_FOUND"))
                .await;
            break;
        };
        let mut prompt =
            json!({"method":"prompt.start","scope":scope,"params":{"taskId":id,"input":input}});
        let active = if view.running.is_some() {
            if let Some(turn) = p.get("expectedTurnId") {
                prompt["params"]["turnId"] = turn.clone();
            }
            let Some(task) = metadata(host, scope, id, cancel).await else {
                delivery.respond(host, error).await;
                break;
            };
            Some(task)
        } else {
            None
        };
        match delivery.execution(host, json!({"state":"starting"})).await {
            Some(true) => (),
            Some(false) => {
                delivery.respond(host, error).await;
                break;
            }
            None => {
                delivery.respond(host, manual.then_some(UNKNOWN)).await;
                break;
            }
        }
        if let Some(task) = active {
            // 领取后只允许明确未投递的引导解除占用，未知结果不能回退到普通发送。
            match turn::steer(
                host,
                view,
                scope,
                &prompt["params"],
                delivery.row["id"].as_str(),
                cancel,
            )
            .await
            {
                Ok(turn) => delivery.accept(host, &turn, &task["provider"]).await,
                Err(turn::UNSENT) if delivery.execution(host, Value::Null).await == Some(true) => {
                    changed_event(host, project, id, &task["provider"])?;
                    delivery.respond(host, error).await;
                }
                Err(_) => delivery.respond(host, Some(UNKNOWN)).await,
            }
            break;
        }
        if !terminal.is_null() {
            host.wait_output().await;
            host.send(terminal.take()).ok()?;
        }
        let stop = if manual { cancel } else { &fresh };
        let Ok(done) = turn::start(host, entry, guard, &prompt, stop, Some(&mut delivery)).await
        else {
            // start 仅在确认尚未交给 Agent 时返回 Err。未知结果始终保留 starting。
            let cleared = delivery.execution(host, Value::Null).await == Some(true);
            if cleared && let Some(task) = metadata(host, scope, id, &fresh).await {
                changed_event(host, project, id, &task["provider"])?;
            }
            delivery
                .respond(
                    host,
                    manual.then_some(if cleared { FAILED } else { UNKNOWN }),
                )
                .await;
            break;
        };
        terminal = done;
        delivery.manual = false;
    }
    delivery
        .respond(host, delivery.manual.then_some(FAILED))
        .await;
    Some(terminal)
}
