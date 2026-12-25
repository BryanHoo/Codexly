use super::*;
use crate::agents::{OpenUrls, PromptEvent};
use std::{cell::RefCell, rc::Rc};
use tokio::sync::{Mutex, mpsc};

#[derive(Default)]
pub(crate) struct Background {
    pub(in crate::task::history) writing: Mutex<()>,
    invalid: std::cell::Cell<bool>,
    ingesting: std::cell::Cell<bool>,
    active: RefCell<Option<Rc<interaction::Active>>>,
}

impl Background {
    pub(crate) fn busy(&self) -> bool {
        self.active.borrow().is_some()
    }

    pub(in crate::task::history) fn merge(&self, snapshot: &mut Value, first: bool) -> Option<()> {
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

        loop {
            // 父回合可能尚未发布历史头。等待写入权时仍排空有界队列，避免阻塞同连接的 RPC。
            let next = tokio::select! {
                biased;
                _guard=self.writing.lock(),if flush=>{
                    self.finish(host,&scope,task,dir,false).await;
                    // 空闲回收会跳过后台写入，完成后重新检查已退订的连接。
                    host.views.detached.notify_one();
                    flush=false;
                    continue
                }
                next=rx.recv()=>next,
            };
            let Some(event) = next else {
                if self.active.borrow().is_some() {
                    let _guard = self.writing.lock().await;
                    self.finish(host, &scope, task, dir, true).await;
                    if let Some(active) = self.active.take() {
                        host.views.active.borrow_mut().remove(&events.id);
                        active.expire(host, |_| true);
                    }
                    host.views.detached.notify_one();
                }
                break;
            };
            if matches!(event, PromptEvent::Withdraw) {
                if let Some(active) = self.active.borrow().as_ref() {
                    active.expire(host, |_| false);
                }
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
                PromptEvent::Child(card, u, idle) => {
                    if !self.invalid.get() {
                        self.invalid.set(
                            events
                                .ingest(&active, &mut plans, dir, Some(&card), u)
                                .await
                                .is_none(),
                        );
                    }
                    if idle {
                        active.expire(host, |view| {
                            view["acpSubagent"]["sessionId"] == card["sessionId"]
                        });
                    }
                }
                PromptEvent::Interaction(p, child, name, reply) => {
                    active.ask(&events, &p, child.as_deref(), name.as_deref(), *reply)
                }
                _ => unreachable!(),
            }
            self.ingesting.set(false);
        }
    }

    // 调用方持有 writing。进程间写锁被占用时，仍保留完整投影，下一次收尾继续尝试。
    pub(super) async fn finish(
        &self,
        host: &Host,
        project: &Value,
        task: &str,
        dir: &Path,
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
            // 后台只追加到已有的已提交历史，不能清除前台的待补标记或重建丢失的目录。
            let path = dir.to_path_buf();
            let head = tokio::task::spawn_blocking(move || {
                if !fs::symlink_metadata(&path).ok()?.is_dir() {
                    return None;
                }
                read_head(&path)
            })
            .await
            .ok()??;
            if head.is_null() || head["turnPending"] == true || head["forkPending"] == true {
                return None;
            }
            self.active.take();
            host.views.active.borrow_mut().remove(&events.id);
            active.expire(host, |_| true);
            if self.invalid.replace(false) {
                return None;
            }
            let Projection {
                mut turn, items, ..
            } = active.projection.take();
            turn["completedAt"] = json!(jiff::Timestamp::now().to_string());
            let mut commit = Some(prepare_commit(&events, Value::Null, head, turn, items)?);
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
