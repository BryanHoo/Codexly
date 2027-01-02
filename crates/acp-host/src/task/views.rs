mod management;
use super::*;
use crate::agents::Catalog;
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::{Rc, Weak},
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

type Key = (String, String);

enum Submission {
    Starting(CancellationToken),
    Running(Weak<interaction::Active>),
    Stopping,
    Stopped(Instant),
}

#[derive(Default)]
pub(crate) struct Views {
    submissions: RefCell<HashMap<Key, Submission>>,
    pub(super) active: RefCell<HashMap<String, Rc<interaction::Active>>>,
    pub(super) outputs: output::Outputs,
    tasks: RefCell<HashMap<Key, Rc<Mutex<View>>>>,
    pub(super) checking: RefCell<HashSet<Key>>,
    before_turn: RefCell<HashSet<Key>>,
    closing: RefCell<HashSet<String>>,
    retained: Cell<usize>,
    pub(crate) detached: tokio::sync::Notify,
}

#[derive(Default)]
pub(super) struct View {
    pub(super) failed: Option<Box<history::turn::Commit>>,
    pub(super) running: Option<Rc<interaction::Active>>,
    pub(super) live: Option<crate::agents::Live>,
    leases: HashSet<String>,
    expires_at: Option<Instant>,
    pub(super) cache: Option<(PathBuf, String)>,
}

impl View {
    pub(super) async fn acquire(&mut self, host: &Host, dir: &Path) -> Option<bool> {
        if let Some((held, _)) = &self.cache {
            return (held == dir).then_some(true);
        }
        let key = format!("history-cache:{}", project_path(dir));
        let owner = Catalog::claim(host, &key).await.ok()?;
        self.cache = owner.map(|owner| (dir.to_owned(), owner));
        Some(self.cache.is_some())
    }

    pub(super) async fn close_session(&mut self) {
        self.expires_at = None;
        crate::agents::Live::close(&mut self.live).await;
    }

    fn detach(&mut self) -> bool {
        let Some(live) = &self.live else { return false };
        // 跨项目共享和无法单独关闭的会话短时复用，其余连接只等后台审批和写入结束。
        let delay = if live.keep_detached() {
            Duration::from_secs(30)
        } else if live.background.busy() {
            Duration::ZERO
        } else {
            return false;
        };
        // 重复退订和无关的元数据查询不能延长空闲期限。
        self.expires_at
            .get_or_insert_with(|| Instant::now() + delay);
        true
    }

    async fn release(&mut self, host: &Host, touch: bool) -> Option<()> {
        self.close_session().await;
        if let Some((dir, owner)) = &self.cache {
            let key = format!("history-cache:{}", project_path(dir));
            // 批量搜索已单独保护命中项，未命中的任务不应挤掉用户最近打开的历史。
            if touch {
                update_policy(dir.clone(), true).await;
            }
            Catalog::release(host, &key, owner).await.ok()?;
            self.cache = None;
            let _ = host.maintenance.try_send(());
        }
        Some(())
    }

    async fn apply(
        &mut self,
        host: &Host,
        method: &str,
        scope: &Value,
        params: &Value,
        id: &str,
        cancel: CancellationToken,
    ) -> Option<Value> {
        if method.starts_with("queue.") {
            return history::queue::request(host, method, scope, params, id, &cancel).await;
        }
        if method == "attachment.export" {
            // 任务不存在或跨项目时返回协议错误。只有通过归属校验后，空结果才表示附件不可用。
            metadata(host, scope, id, &cancel).await?;
            let file = history::attachments::export(host, self, scope, params, id, &cancel).await;
            return Some(file.unwrap_or(Value::Null));
        }
        if method == "session.memory" {
            metadata(host, scope, id, &cancel).await?;
            return Some(json!({"status":"unsupported","summary":null}));
        }
        if method == "session.unsubscribe" {
            let task = metadata(host, scope, id, &cancel).await?;
            // 退订不撤销其他窗口的 lease，活动回合和后台写入必须先完成。
            let status = if self.failed.is_some()
                || self.running.is_some()
                || self
                    .live
                    .as_ref()
                    .is_some_and(|live| live.background.busy())
            {
                "busy"
            } else if self.expires_at.is_none()
                && self.live.as_ref().is_some_and(|live| live.bound_to(&task))
            {
                if !self.detach() {
                    // 只结束空闲会话，仍在查看历史的窗口继续持有缓存保护。
                    self.close_session().await;
                }
                "unsubscribed"
            } else {
                "notLoaded"
            };
            return Some(json!({"taskId":id,"status":status}));
        }
        if method == "session.rewind" {
            return history::rewind(host, self, scope, params, id, &cancel).await;
        }
        if matches!(
            method,
            "task.rename" | "task.pin" | "task.archive" | "task.unarchive" | "task.delete"
        ) {
            return self.manage(host, method, scope, params, id, &cancel).await;
        }
        if method == "task.fork" {
            return history::fork::start(host, self, scope, params, id, &cancel).await;
        }
        if method == "search.occurrences" {
            return history::search::request(host, self, scope, params, id, cancel).await;
        }
        if matches!(
            method,
            "session.state.read"
                | "session.config.read"
                | "session.config.write"
                | "session.goal.control"
        ) {
            let goal = if method == "session.goal.control" {
                Some(
                    params["action"]
                        .as_str()
                        .filter(|s| matches!(*s, "pause" | "resume" | "clear"))?,
                )
            } else {
                None
            };
            let change = match (method, params.as_object()?.len()) {
                ("session.goal.control", 2) => None,
                ("session.state.read" | "session.config.read", 1) => None,
                ("session.config.write", 3) if crate::agents::valid_change(params) => Some(params),
                _ => return None,
            };
            if scope["runtimeWorkspaceRoots"].as_array()?.len() != 1 {
                return None;
            }
            if self.running.is_some() {
                if change.is_some() {
                    return None;
                }
                let task = metadata(host, scope, id, &cancel).await?;
                authorized_directory(host, scope, Some(absolute(&task["cwd"])?)).await?;
                let live = self.live.as_ref().filter(|live| live.bound_to(&task))?;
                if let Some(action) = goal {
                    return live.control_goal(action, &cancel).await;
                }
                let mut state = live.session_state(&cancel).await?;
                return Some(if method == "session.state.read" {
                    state
                } else {
                    state["configOptions"].take()
                });
            }
            let result = async {
                let task = metadata(host, scope, id, &cancel).await?;
                let cwd = authorized_directory(host, scope, Some(absolute(&task["cwd"])?)).await?;
                // 只处理空闲任务，首次创建与中断恢复共用任务租约。其他宿主持有缓存时不能争抢原生写入权。
                if goal.is_some() && !task["sessionId"].is_string() {
                    return None;
                }
                if task["status"] != "idle"
                    || !matches!(task.get("sessionId"), Some(Value::Null | Value::String(_)))
                {
                    return None;
                }
                let (key, dir, acquired) = history::acquire(host, self, id).await?;
                if !acquired {
                    return None;
                }
                // 领取期间目录可能已改绑，迟到的快照不得用于恢复旧会话。
                if metadata(host, scope, id, &cancel).await? != task {
                    return None;
                }
                history::restore_evicted(host, self, scope, &task, &key, &dir, &cancel).await?;
                host.agents
                    .restore_session(
                        host,
                        &task,
                        &key,
                        &cwd,
                        &cancel,
                        crate::agents::Restore::Config {
                            overrides: [None; 2],
                            directories: None,
                            change,
                            state: change.is_some() || method == "session.state.read",
                            slot: (task["sessionId"].is_null()
                                || goal.is_some()
                                || !self.leases.is_empty()
                                || self.live.is_some())
                            .then_some(&mut self.live),
                        },
                    )
                    .await
                    .ok()
                    .map(|(mut state, _)| {
                        if change.is_none() {return state}
                        // 完成配置落盘后再通知其他视图。写入回执仍只包含选项数组。
                        let _=host.send(json!({"projectId":scope["id"],"event":{"provider":task["provider"],"type":"acp.session.updated","taskId":id,"payload":{"state":state}}}));
                        state["configOptions"].take()
                    })
            }
            .await;
            // 绑定校验失败或配置未能提交时，原进程可能仍持有旧身份或未确认值。
            if result.is_none() {
                if !self
                    .live
                    .as_ref()
                    .is_some_and(|live| live.background.busy())
                {
                    self.close_session().await;
                }
                // 仍在审批的后台会话可以完成原工作，但不能借旧连接执行本次目标控制。
                return None;
            }
            if let Some(action) = goal {
                return self.live.as_ref()?.control_goal(action, &cancel).await;
            }
            return result;
        }
        let lease = params["leaseId"].as_str()?;
        if params.as_object()?.len() != 2
            || lease.trim().is_empty()
            || lease.encode_utf16().take(129).count() > 128
        {
            return None;
        }
        if method == "task.retain" {
            // 视图在首屏到达后登记。只验证目录归属并保留已绑定的历史，不加载原生会话。
            let task = metadata(host, scope, id, &cancel).await?;
            if !self.leases.contains(lease) {
                if self.leases.len() >= 64
                    || (self.leases.is_empty() && host.views.retained.get() >= 512)
                {
                    return None;
                }
                if self.leases.is_empty() {
                    // 首屏读取可能已经释放跨进程缓存锁。空任务尚无历史，等实际读取时再领取。
                    if task["sessionId"].is_string() && self.cache.is_none() {
                        history::acquire(host, self, id).await?;
                    }
                    // 领取缓存期间其他任务也可完成登记，计数前必须再次检查全局上限。
                    if host.views.retained.get() >= 512 {
                        return None;
                    }
                    host.views.retained.set(host.views.retained.get() + 1);
                }
                self.leases.insert(lease.to_owned());
            }
        } else if self.leases.remove(lease) && self.leases.is_empty() {
            host.views.retained.set(host.views.retained.get() - 1);
        }
        Some(Value::Null)
    }
}

impl Views {
    // 回合结束后，子会话仍能发出审批或提交后台段。暖连接与只读视图本身不保活。
    pub(crate) fn has_pending_work(&self) -> bool {
        self.tasks.borrow().values().any(|entry| {
            let Ok(view) = entry.try_lock() else {
                return true;
            };
            view.running.is_some()
                || view.failed.is_some()
                || view.live.as_ref().is_some_and(|live| {
                    live.background.busy() || live.background.writing.try_lock().is_err()
                })
        })
    }

    pub(super) fn fork_target(&self, project: &str, id: &str) -> Rc<Mutex<View>> {
        self.tasks
            .borrow_mut()
            .entry((project.to_owned(), id.to_owned()))
            .or_default()
            .clone()
    }

    pub(super) fn bind_fork(&self, view: &mut View, live: crate::agents::Live) {
        view.live = Some(live);
        if view.leases.is_empty() && view.detach() {
            self.detached.notify_one();
        }
    }

    // 共享进程出现未收敛的会话时，其他任务在空闲后释放连接。不能抢占活动回合或后台审批。
    fn oldest_idle(&self) -> Option<(Key, Instant)> {
        self.tasks
            .borrow()
            .iter()
            .filter_map(|(key, entry)| {
                let view = entry.try_lock().ok()?;
                let live = view.live.as_ref()?;
                // 暖会话进程退出时会唤醒回收循环。失效连接无需等满保留期，仍订阅的视图继续保护缓存。
                let deadline =
                    if live.retiring() || (view.expires_at.is_some() && !live.keep_detached()) {
                        Instant::now()
                    } else {
                        view.expires_at?
                    };
                if view.running.is_some() || live.background.busy() {
                    return None;
                }
                Some((key.clone(), deadline))
            })
            .min_by_key(|(_, deadline)| *deadline)
    }

    pub(crate) async fn reclaim_idle(&self, host: &Host) {
        let Some((key, _)) = self.oldest_idle() else {
            return;
        };
        let entry = self.tasks.borrow()[&key].clone();
        let Ok(mut view) = entry.try_lock() else {
            return;
        };
        // 取候选和锁定之间没有让出事件循环。先关闭进程再交还缓存，避免迟到的通知写入已淘汰的历史。
        // 正常退订只回收引擎；异常隔离的共享进程仍按原协议交还旧绑定和缓存，供下一次恢复重取。
        if !view.leases.is_empty() && !view.live.as_ref().is_some_and(|live| live.retiring()) {
            view.close_session().await;
            return;
        }
        if view.release(host, true).await.is_some()
            && view.leases.is_empty()
            && view.failed.is_none()
            && Rc::strong_count(&entry) == 2
        {
            self.tasks.borrow_mut().remove(&key);
        }
    }

    pub(crate) async fn expire_idle(&self, host: &Host) {
        loop {
            if let Some((_, deadline)) = self.oldest_idle() {
                let delay = deadline.saturating_duration_since(Instant::now());
                if delay.is_zero() {
                    self.reclaim_idle(host).await;
                    continue;
                }
                tokio::select! {
                    _ = tokio::time::sleep(delay) => (),
                    _ = self.detached.notified() => (),
                }
            } else {
                self.detached.notified().await;
            }
        }
    }

    pub(super) fn is_closing(&self, project: &str) -> bool {
        self.closing.borrow().contains(project)
    }

    pub(crate) async fn steer(
        &self,
        host: &Host,
        message: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value, &'static str> {
        use history::turn::UNSENT;
        let scope = &message["scope"];
        project_scope(scope).ok_or(UNSENT)?;
        let project = scope["id"].as_str().ok_or(UNSENT)?;
        let p = &message["params"];
        let task = p["taskId"].as_str().ok_or(UNSENT)?;
        if self.is_closing(project) {
            return Err(UNSENT);
        }
        let entry = self
            .tasks
            .borrow()
            .get(&(project.to_owned(), task.to_owned()))
            .cloned();
        let Some(entry) = entry else {
            metadata(host, scope, task, cancel)
                .await
                .ok_or("ACP_HOST_REQUEST_FAILED")?;
            return Err(UNSENT);
        };
        // 与回合收尾共用视图锁。即使 prompt 先返回，也要等引导确认落入当前投影才保存历史。
        let view = entry.lock().await;
        history::turn::steer(host, &view, scope, p, None, cancel).await?;
        Ok(json!({"taskId":task,"turnId":p["turnId"],"status":"accepted"}))
    }

    pub(crate) async fn prompt(
        &self,
        host: &Host,
        message: &Value,
        cancel: CancellationToken,
    ) -> Result<Value, &'static str> {
        const FAILED: &str = "ACP_HOST_REQUEST_FAILED";
        let scope = &message["scope"];
        project_scope(scope).ok_or(FAILED)?;
        let project = scope["id"].as_str().ok_or(FAILED)?;
        let p = &message["params"];
        let stop = message["method"] == "prompt.stop";
        if !stop && p.get("idempotencyKey").is_none() {
            return self.request(host, "prompt.start", message, cancel).await;
        }
        let key = p["idempotencyKey"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.encode_utf16().take(129).count() <= 128)
            .ok_or(FAILED)?;
        if (stop && p.as_object().is_none_or(|o| o.len() != 1))
            || self.closing.borrow().contains(project)
        {
            return Err(FAILED);
        }
        let identity = (project.to_owned(), key.to_owned());
        let active = {
            let mut entries = self.submissions.borrow_mut();
            let now = Instant::now();
            entries.retain(|_, entry| !matches!(entry,Submission::Stopped(expiry) if *expiry<=now));
            if !entries.contains_key(&identity)
                && entries.keys().filter(|(id, _)| id == project).count() >= 1024
            {
                return Err(FAILED);
            }
            // 停止可能早于发送。用项目隔离短期记录，不按当前任务或当前回合猜测目标。
            if stop {
                // 在途提交必须先退出启动或收尾流程，才能开始计算停止记录的有效期。
                match entries.get_mut(&identity) {
                    Some(Submission::Stopping | Submission::Stopped(_)) => None,
                    Some(entry) => match std::mem::replace(entry, Submission::Stopping) {
                        Submission::Starting(token) => {
                            token.cancel();
                            None
                        }
                        Submission::Running(turn) => turn.upgrade(),
                        _ => None,
                    },
                    None => {
                        entries.insert(
                            identity.clone(),
                            Submission::Stopped(now + Duration::from_secs(60)),
                        );
                        None
                    }
                }
            } else {
                match entries.get(&identity) {
                    Some(Submission::Stopped(_)) => return Err(history::turn::UNSENT),
                    Some(_) => return Err(FAILED),
                    None => {
                        entries.insert(identity.clone(), Submission::Starting(cancel.clone()));
                    }
                }
                None
            }
        };
        if stop {
            if let Some(turn) = active {
                turn.interrupt.cancel();
                turn.sent.cancelled().await;
            }
            return Ok(json!({}));
        }
        let result = self.request(host, "prompt.start", message, cancel).await;
        let mut entries = self.submissions.borrow_mut();
        if matches!(entries.remove(&identity), Some(Submission::Stopping)) {
            entries.insert(
                identity,
                Submission::Stopped(Instant::now() + Duration::from_secs(60)),
            );
        }
        // 已接受的提交即使后续执行失败也返回终态事件。仅未发出回执的启动失败允许重试。
        result
    }

    pub(super) fn submitted(&self, active: &Rc<interaction::Active>, params: &Value) {
        if let Some(key) = params["idempotencyKey"].as_str() {
            self.submissions.borrow_mut().insert(
                (active.project.clone(), key.to_owned()),
                Submission::Running(Rc::downgrade(active)),
            );
        }
    }

    pub(crate) async fn request(
        &self,
        host: &Host,
        method: &str,
        message: &Value,
        cancel: CancellationToken,
    ) -> Result<Value, &'static str> {
        let failure = if method == "prompt.start" {
            history::turn::UNSENT
        } else {
            "ACP_HOST_REQUEST_FAILED"
        };
        let scope = &message["scope"];
        project_scope(scope).ok_or(failure)?;
        let project = scope["id"].as_str().ok_or(failure)?;
        let params = &message["params"];
        let id = params["taskId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(failure)?;
        // 审批和中断不能等待活动回合持有的任务锁。旧回合的中断只确认，不转发给新回合。
        if matches!(method, "turn.interrupt" | "request.resolve") {
            let turn = params["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or(failure)?;
            let active = self.active.borrow().get(turn).cloned();
            let Some(active) = active else {
                if method == "request.resolve" {
                    return Err(interaction::EXPIRED);
                }
                // 迟到的中断只对仍属于当前项目的任务幂等。
                metadata(host, scope, id, &cancel).await.ok_or(failure)?;
                return Ok(Value::Null);
            };
            if active.project != project || active.task != id || cancel.is_cancelled() {
                return Err(failure);
            }
            if method == "request.resolve" {
                return active.resolve(host, params);
            }
            // 后台段没有独立的 prompt。不能把后台 ID 路由成父会话的取消通知。
            if active.projection.borrow().background() {
                return Err(failure);
            }
            active.interrupt.cancel();
            active.sent.cancelled().await;
            return Ok(Value::Null);
        }
        if self.closing.borrow().contains(project) {
            return Err(failure);
        }
        // 日志长轮询不占视图锁，避免拖慢快照与回合收尾。
        if method == "command-output.read" {
            return self
                .outputs
                .read(project, id, params, cancel)
                .await
                .ok_or(failure);
        }
        let key = (project.to_owned(), id.to_owned());
        // 先登记再等目录回执，避免迟到的 retain 越过 release。不同任务可并行读盘。
        let entry = self
            .tasks
            .borrow_mut()
            .entry(key.clone())
            .or_default()
            .clone();
        // 首屏已交付时，发送等待恢复完成，热搜索直接读取已提交历史。
        let checking = self.checking.borrow().contains(&key);
        if method == "search.occurrences"
            && checking
            && let Some(page) =
                history::search::cached(host, scope, params, id, cancel.clone()).await
        {
            return Ok(page);
        }
        let turn = matches!(method, "turn.start" | "prompt.start");
        // 活动回合期间拒绝重复提交，不能排队到前一回合结束后再发送。
        // 首屏恢复结束后，读取仍可能在释放会话和缓存租约。允许一次发送等待读取和视图增减，
        // 直到它们交还任务锁，不能把打开第二个窗口误判为重复提交。
        let wait_for_read = turn && self.before_turn.borrow_mut().remove(&key);
        let mut guard = Some(if turn && !wait_for_read {
            entry.try_lock().map_err(|_| failure)?
        } else if wait_for_read {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(failure),
                view = entry.lock() => view,
            }
        } else {
            entry.lock().await
        });
        let before_turn = matches!(
            method,
            "task.read" | "attachment.export" | "task.retain" | "task.release"
        ) && guard.as_ref().is_some_and(|v| v.running.is_none());
        if before_turn {
            self.before_turn.borrow_mut().insert(key.clone());
        }
        let result = if turn {
            if guard.as_ref().ok_or(failure)?.running.is_some() {
                return Err(failure);
            }
            history::turn::start(host, &entry, &mut guard, message, &cancel, None)
                .await
                .map_err(|error| match error {
                    history::turn::StartError::Agent(code) => code,
                    history::turn::StartError::Unsent => failure,
                })
        } else if method == "task.read" {
            history::read(
                host,
                guard.as_mut().ok_or(failure)?,
                message,
                id,
                cancel.clone(),
            )
            .await
            .ok_or(failure)
        } else {
            guard
                .as_mut()
                .ok_or(failure)?
                .apply(host, method, scope, params, id, cancel.clone())
                .await
                .ok_or(failure)
        };
        let delivery = matches!(
            method,
            "queue.add" | "queue.update" | "queue.start" | "queue.delete"
        );
        // 冲突没有提交，禁止触发后续自动投递或消费附件。
        let result = if result.as_ref().is_ok_and(|v| {
            (method == "queue.add" && v["messageConflict"] == true)
                || (method == "task.fork" && v["creationConflict"] == true)
        }) {
            Err("IDEMPOTENCY_CONFLICT")
        } else if method.starts_with("queue.")
            && result.as_ref().is_ok_and(|v| v["queueConflict"] == true)
        {
            Err("QUEUE_CHANGED")
        } else if method == "task.rename"
            && result.as_ref().is_ok_and(|v| v["titleConflict"] == true)
        {
            Err("TASK_TITLE_CHANGED")
        } else if (turn || delivery)
            && let Ok(initial) = result
        {
            history::queue::run(host, &entry, &mut guard, message, initial, &cancel)
                .await
                .ok_or(failure)
        } else {
            result
        };
        let mut view = guard.ok_or(failure)?;
        if result.is_ok()
            && (turn
                || matches!(
                    method,
                    "task.retain"
                        | "session.config.read"
                        | "session.config.write"
                        | "session.state.read"
                        | "session.goal.control"
                        | "session.rewind"
                ))
        {
            view.expires_at = None;
        }
        let release = view.running.is_none() && view.leases.is_empty() && !view.detach();
        let released = release
            && view
                .release(host, method != "search.occurrences")
                .await
                .is_some();
        // 释放租约可能异步等待目录回执。移除任务映射前重新检查余量，避免下一回合抢在终态前入队。
        if (turn || delivery || (release && method == "task.read"))
            && result.as_ref().is_ok_and(|frame| !frame.is_null())
        {
            host.wait_output().await;
        }
        if before_turn {
            self.before_turn.borrow_mut().remove(&key);
        }
        if release {
            if !released
                && !turn
                && !delivery
                && !(method == "task.read" && result == Ok(Value::Null))
            {
                return Err(failure);
            }
            // 除映射和当前请求外没有等待者，才可移除串行队列。
            if released && view.failed.is_none() && Rc::strong_count(&entry) == 2 {
                self.tasks.borrow_mut().remove(&key);
            }
        }
        if view.expires_at.is_some() || view.live.as_ref().is_some_and(|l| l.retiring()) {
            self.detached.notify_one();
        }
        drop(view);
        // 客户端收到终态后可立即提交下一条。先完成历史和视图租约释放，活动期间仍用 try_lock 拒绝并发提交。
        if turn || delivery {
            let frame = result?;
            if !frame.is_null() {
                host.send(frame).map_err(|_| failure)?;
            }
            return Ok(Value::Null);
        }
        result
    }

    pub(crate) async fn close(&self, host: &Host, params: &Value) -> Option<Value> {
        let project = params["projectId"].as_str()?;
        if project.is_empty()
            || project == "temporary"
            || !self.closing.borrow_mut().insert(project.to_owned())
        {
            return None;
        }
        // 关闭期间拒绝新请求，等待在途读取和早先排队的订阅。单项释放失败仍清理其余任务。
        let entries: Vec<_> = self
            .tasks
            .borrow()
            .iter()
            .filter(|((p, _), _)| p == project)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut ok = true;
        for (key, entry) in entries {
            let mut view = entry.lock().await;
            // 关闭项目仍需等待已提交回合收尾，等待时不能阻塞它重新取得视图锁。
            while let Some(running) = view.running.clone() {
                drop(view);
                running.finished.cancelled().await;
                view = entry.lock().await;
            }
            if view.release(host, true).await.is_none() {
                ok = false;
                continue;
            }
            if !view.leases.is_empty() {
                self.retained.set(self.retained.get() - 1);
            }
            self.tasks.borrow_mut().remove(&key);
        }
        self.submissions
            .borrow_mut()
            .retain(|(p, _), _| p != project);
        self.outputs.release(project);
        self.closing.borrow_mut().remove(project);
        ok.then(|| json!(project))
    }
}
