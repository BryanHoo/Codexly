use super::*;
use crate::agents::{OpenUrls, PromptEvent};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{Arc, atomic::Ordering},
};
use tokio::sync::{Mutex, mpsc};

#[derive(Default)]
pub(crate) struct Background {
    pub(in crate::task::history) writing: Mutex<()>,
    // 与 SDK 回调共享活动标记。即使尚未收到正文，也不能回收已开始工作的子会话或自主目标。
    pub(crate) state: Arc<crate::agents::SessionState>,
    invalid: std::cell::Cell<bool>,
    ingesting: std::cell::Cell<bool>,
    active: RefCell<Option<Rc<interaction::Active>>>,
    waiting: RefCell<Vec<(String, std::rc::Weak<interaction::Active>)>>,
    pub(super) closed: std::cell::Cell<bool>,
}

impl Background {
    pub(in crate::task::history) fn working(&self) -> bool {
        self.state.working.load(Ordering::Relaxed)
    }

    pub(crate) fn busy(&self) -> bool {
        self.working()
            || self.active.borrow().is_some()
            || self
                .waiting
                .borrow()
                .iter()
                .any(|(_, active)| active.strong_count() > 0)
    }

    // 父回合结束不代表子会话停止。沿用原 turnId 及请求句柄，不重发审批，也不保留已提交的正文。
    pub(super) fn finish_turn(
        &self,
        host: &Host,
        id: &str,
        active: &Rc<interaction::Active>,
    ) -> interaction::Expired {
        let mut expired = interaction::Expired::default();
        let background = active.projection.borrow().background();
        active.expire(&mut expired, |q| {
            self.closed.get() || (!background && q.get("acpSubagent").is_none())
        });
        self.expire(host, &mut expired, |_| false);
        if active.waiting() {
            self.waiting
                .borrow_mut()
                .push((id.to_owned(), Rc::downgrade(active)));
        } else {
            host.views.active.borrow_mut().remove(id);
        }
        expired
    }

    pub(super) fn expire(
        &self,
        host: &Host,
        expired: &mut interaction::Expired,
        matches: impl Fn(&Value) -> bool,
    ) {
        self.waiting.borrow_mut().retain(|(id, reference)| {
            let Some(active) = reference.upgrade() else {
                return false;
            };
            active.expire(expired, &matches);
            if active.waiting() {
                return true;
            }
            host.views.active.borrow_mut().remove(id);
            false
        });
    }

    async fn expire_background(&self, host: &Host, matches: impl Fn(&Value) -> bool) {
        let mut expired = interaction::Expired::default();
        self.expire(host, &mut expired, &matches);
        if let Some(active) = self.active.borrow().as_ref() {
            active.expire(&mut expired, matches);
        }
        expired.publish(host).await;
    }

    pub(in crate::task::history) fn merge(&self, snapshot: &mut Value, first: bool) -> Option<()> {
        for (_, active) in self.waiting.borrow().iter() {
            if let Some(active) = active.upgrade() {
                snapshot["pendingRequests"]
                    .as_array_mut()?
                    .append(active.pending().as_array_mut()?);
            }
        }
        let current = self.active.borrow();
        let Some(active) = current.as_ref() else {
            return Some(());
        };
        if first {
            let projection = active.projection.borrow();
            let mut turn = projection.turn.clone();
            turn["items"]
                .as_array_mut()?
                .extend(projection.items.values().cloned());
            public_titles(&mut turn)?;
            snapshot["turns"].as_array_mut()?.push(turn);
        }
        snapshot["pendingRequests"]
            .as_array_mut()?
            .append(active.pending().as_array_mut()?);
        Some(())
    }

    pub(crate) async fn run(
        &self,
        host: &Host,
        (project, task, provider): (&str, &str, &str),
        dir: &Path,
        opened: OpenUrls,
        mut rx: mpsc::Receiver<PromptEvent>,
    ) {
        let scope = json!(project);
        let mut events = Events {
            host,
            project: &scope,
            provider,
            task,
            id: String::new(),
        };
        let mut plans = Plans::default();
        let mut flush = false;
        let mut report = false;

        loop {
            // 父回合可能尚未发布历史头。等待写入权时仍排空有界队列，避免阻塞同连接的 RPC。
            let next = tokio::select! {
                biased;
                _guard = self.writing.lock(), if flush => {
                    self.finish(host, &scope, task, false).await;
                    // 空闲回收会跳过后台写入，完成后重新检查已退订的连接。
                    host.views.detached.notify_one();
                    flush = false;
                    report = false;
                    continue
                }
                next = rx.recv() => next,
                // 子会话空闲后父级仍可继续汇报，没有新的 prompt 响应作为结束信号。
                // 静默后只提交历史段，保留审批句柄，后续通知仍可继续写入。
                _ = tokio::time::sleep(std::time::Duration::from_secs(30)), if report && !flush => {
                    flush = !self.working();
                    report = false;
                    continue
                }
            };
            let Some(event) = next else {
                self.closed.set(true);
                self.state.working.store(false, Ordering::Relaxed);
                self.expire_background(host, |_| true).await;
                if self.active.borrow().is_some() {
                    let _guard = self.writing.lock().await;
                    self.finish(host, &scope, task, true).await;
                    if self.active.take().is_some() {
                        host.views.active.borrow_mut().remove(&events.id);
                    }
                    host.views.detached.notify_one();
                }
                break;
            };
            if matches!(event, PromptEvent::Withdraw) {
                self.expire_background(host, |_| false).await;
                continue;
            }
            if matches!(event, PromptEvent::Flush) {
                flush = self.active.borrow().is_some();
                continue;
            }
            let active = self
                .active
                .borrow_mut()
                .get_or_insert_with(|| {
                    plans = Plans::default();
                    events.id = Uuid::new_v4().to_string();
                    let active = Rc::new(interaction::Active::new(
                        project,
                        task,
                        provider,
                        opened.clone(),
                    ));
                    let start = jiff::Timestamp::now().to_string();
                    active.projection.borrow_mut().turn = json!({
                        "id":events.id, "acpBackground":true, "status":"completed",
                        "startedAt":start, "completedAt":null, "error":null, "items":[]
                    });
                    host.views
                        .active
                        .borrow_mut()
                        .insert(events.id.clone(), active.clone());
                    events.emit(
                        "acp.background.updated",
                        None,
                        json!({"startedAt":start,"completedAt":null}),
                    );
                    active
                })
                .clone();
            flush = false;
            self.ingesting.set(true);
            match event {
                PromptEvent::Update(u) => {
                    if !self.invalid.get() {
                        self.invalid.set(
                            events
                                .ingest(&active, &mut plans, dir, None, u)
                                .await
                                .is_none(),
                        );
                    }
                }
                PromptEvent::Child(card, u, cancelled) => {
                    if !self.invalid.get() {
                        self.invalid.set(
                            events
                                .ingest(&active, &mut plans, dir, Some(&card), u)
                                .await
                                .is_none(),
                        );
                    }
                    if cancelled {
                        let stopped =
                            |view: &Value| view["acpSubagent"]["sessionId"] == card["sessionId"];
                        self.expire_background(host, stopped).await;
                    }
                }
                PromptEvent::Interaction(p, child, name, auto_approve, reply) => {
                    host.wait_reply().await;
                    active.ask(
                        &events,
                        &p,
                        child.as_deref(),
                        name.as_deref(),
                        auto_approve,
                        *reply,
                    );
                }
                _ => unreachable!(),
            }
            self.ingesting.set(false);
            report = !self.working();
        }
    }

    // 调用方持有 writing。进程间写锁被占用时，仍保留完整投影，下一次收尾继续尝试。
    pub(super) async fn finish(
        &self,
        host: &Host,
        project: &Value,
        task: &str,
        closing: bool,
    ) -> Option<()> {
        // 媒体解码期间不能提前取走活动投影，避免下一条前台发送截断后台消息。
        if self.ingesting.get() {
            return None;
        }
        let Some(active) = self.active.borrow().clone() else {
            return Some(());
        };
        let id = active.projection.borrow().turn["id"].as_str()?.to_owned();
        let events = Events {
            host,
            project,
            task,
            provider: &active.provider,
            id,
        };
        // 复用前台的规范路径及写锁键，避免 macOS 的 /var 别名或 Windows 扩展路径绕开互斥。
        let (_, path) = location(host, task).await?;
        let dir = path.as_path();
        let lock = format!("history:{}", project_path(dir));
        let Ok(Some(owner)) = Catalog::claim(host, &lock).await else {
            let message = if closing {
                "连接关闭时未能取得历史写锁，后台活动未保存"
            } else {
                "后台历史写锁不可用，已保留待写入内容"
            };
            events.emit(
                "provider.error",
                None,
                json!({"code":"internal_error","message":message,"willRetry":!closing}),
            );
            return None;
        };
        let saved = async {
            // 只收到 resume 实时公告时，本机可能从未加载过历史。创建目录前复核任务归属。
            if !tokio::fs::try_exists(dir).await.ok()? {
                let kind = if project == "temporary" {
                    "temporary"
                } else {
                    "project"
                };
                let scope = json!({"kind":kind,"id":project});
                let row = metadata(host, &scope, task, &CancellationToken::new()).await?;
                if row["provider"] != active.provider || !row["sessionId"].is_string() {
                    return None;
                }
                private_directory(dir.parent()?).await.ok()?;
                if private_directory(dir).await.ok()? != dir {
                    return None;
                }
            }
            let path = dir.to_path_buf();
            let load = self.state.can_load();
            let head = tokio::task::spawn_blocking(move || {
                if !fs::symlink_metadata(&path).ok()?.is_dir() {
                    return None;
                }
                let head = read_head(&path)?;
                if !head.is_null() {
                    return Some(head);
                }
                // 缺失头文件但留有历史代际时不能用空头掩盖损坏。可回放的会话下次读取仍须补齐原生历史。
                for entry in fs::read_dir(&path).ok()? {
                    if entry
                        .ok()?
                        .path()
                        .extension()
                        .is_some_and(|ext| ext == "jsonl")
                    {
                        return None;
                    }
                }
                let mut head = empty_head(&path)?;
                if load {
                    head["incomplete"] = json!(true);
                }
                publish(&path, &head)?;
                Some(head)
            })
            .await
            .ok()??;
            if head["turnPending"] == true || head["forkPending"] == true {
                return None;
            }
            self.active.take();
            active.finished.cancel();
            self.finish_turn(host, &events.id, &active)
                .publish(host)
                .await;
            if self.invalid.replace(false) {
                return None;
            }
            let Projection {
                mut turn, items, ..
            } = active.projection.take();
            turn["completedAt"] = json!(jiff::Timestamp::now().to_string());
            let mut commit =
                Some(prepare_commit(&events, Value::Null, head, turn, items, closing).await?);
            Commit::save(&mut commit, dir.to_owned(), task).await
        }
        .await;
        Catalog::release(host, &lock, &owner).await.ok();
        if let Some(turn) = saved {
            events.emit(
                "acp.background.updated",
                None,
                json!({"startedAt":turn["startedAt"],"completedAt":turn["completedAt"]}),
            )
        } else {
            events.emit(
                "provider.error",
                None,
                json!({"code":"internal_error","message":"后台活动保存失败","willRetry":false}),
            );
            None
        }
    }
}
