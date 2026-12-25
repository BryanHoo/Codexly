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
    closing: RefCell<HashSet<String>>,
    retained: Cell<usize>,
}

#[derive(Default)]
pub(super) struct View {
    pub(super) running: Option<Rc<interaction::Active>>,
    pub(super) live: Option<crate::agents::Live>,
    leases: HashSet<String>,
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
        crate::agents::Live::close(&mut self.live).await;
    }
    async fn release(&mut self, host: &Host) -> Option<()> {
        self.close_session().await;
        if let Some((dir, owner)) = &self.cache {
            let key = format!("history-cache:{}", project_path(dir));
            update_policy(dir.clone(), true).await;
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
            return history::attachments::export(host, self, scope, params, id, &cancel).await;
        }
        if method == "session.rewind" {
            return history::rewind(host, self, scope, params, id, &cancel).await;
        }
        if method == "task.fork" {
            return history::fork::start(host, self, scope, params, id, &cancel).await;
        }
        if method == "task.read" {
            return history::read(host, self, scope, params, id, cancel).await;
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
                // 已淘汰的历史必须通过 load 重放，resume 无法补齐正文。
                match tokio::fs::symlink_metadata(dir.join("cache-evicted")).await {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    _ => return None,
                }
                // 领取期间目录可能已改绑，迟到的快照不得用于恢复旧会话。
                if metadata(host, scope, id, &cancel).await? != task {
                    return None;
                }
                host.agents
                    .restore_session(
                        host,
                        &task,
                        &key,
                        &cwd,
                        &cancel,
                        crate::agents::Restore::Config {
                            directories: None,
                            change,
                            state: method == "session.state.read",
                            slot: (goal.is_some() || !self.leases.is_empty())
                                .then_some(&mut self.live),
                        },
                    )
                    .await
                    .ok()
            }
            .await;
            // 绑定校验失败或配置未能提交时，原进程可能仍持有旧身份或未确认值。
            if result.is_none() {
                self.close_session().await;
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
            // 仅通过目录验证归属。首次实际读取才保护缓存，保留视图不加载原生会话。
            metadata(host, scope, id, &cancel).await?;
            if !self.leases.contains(lease) {
                if self.leases.len() >= 64
                    || (self.leases.is_empty() && host.views.retained.get() >= 512)
                {
                    return None;
                }
                if self.leases.is_empty() {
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
            .cloned()
            .ok_or(UNSENT)?;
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
        const UNSENT: &str = "ACP_HOST_PROMPT_NOT_SUBMITTED";
        let scope = &message["scope"];
        project_scope(scope).ok_or(FAILED)?;
        let project = scope["id"].as_str().ok_or(FAILED)?;
        let p = &message["params"];
        let stop = message["method"] == "prompt.stop";
        if !stop && p.get("idempotencyKey").is_none() {
            return self
                .request(host, "prompt.start", message, cancel)
                .await
                .ok_or(FAILED);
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
                    Some(Submission::Stopped(_)) => return Err(UNSENT),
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
            // 已发运行中回执的请求始终返回 Some，绝不能因后续停止而允许上层重新投递。
            return result.ok_or(UNSENT);
        }
        result.ok_or(FAILED)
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
    ) -> Option<Value> {
        let scope = &message["scope"];
        project_scope(scope)?;
        let project = scope["id"].as_str()?;
        let params = &message["params"];
        let id = params["taskId"].as_str().filter(|s| !s.is_empty())?;
        // 审批和中断不能等待活动回合持有的任务锁。旧回合的中断只确认，不转发给新回合。
        if matches!(method, "turn.interrupt" | "request.resolve") {
            let turn = params["turnId"].as_str().filter(|s| !s.is_empty())?;
            let active = self.active.borrow().get(turn).cloned();
            let Some(active) = active else {
                return (method == "turn.interrupt").then_some(Value::Null);
            };
            if active.project != project || active.task != id || cancel.is_cancelled() {
                return None;
            }
            if method == "request.resolve" {
                return active.resolve(host, params);
            }
            // 后台段没有独立的 prompt。不能把后台 ID 路由成父会话的取消通知。
            if active.projection.borrow().background() {
                return None;
            }
            active.interrupt.cancel();
            active.sent.cancelled().await;
            return Some(Value::Null);
        }
        if self.closing.borrow().contains(project) {
            return None;
        }
        // 日志长轮询不占视图锁，避免拖慢快照与回合收尾。
        if method == "command-output.read" {
            return self.outputs.read(project, id, params, cancel).await;
        }
        let key = (project.to_owned(), id.to_owned());
        // 先登记再等目录回执，避免迟到的 retain 越过 release。不同任务可并行读盘。
        let entry = self
            .tasks
            .borrow_mut()
            .entry(key.clone())
            .or_default()
            .clone();
        let turn = matches!(method, "turn.start" | "prompt.start");
        // 活动回合期间拒绝重复提交，不能排队到前一回合结束后再发送。
        let mut guard = Some(if turn {
            entry.try_lock().ok()?
        } else {
            entry.lock().await
        });
        let result = if turn {
            if guard.as_ref()?.running.is_some() {
                return None;
            }
            history::turn::start(host, &entry, &mut guard, message, &cancel, None).await
        } else {
            guard
                .as_mut()?
                .apply(host, method, scope, params, id, cancel.clone())
                .await
        };
        let delivery = matches!(
            method,
            "queue.add" | "queue.update" | "queue.start" | "queue.delete"
        );
        let result = if (turn || delivery)
            && let Some(initial) = result
        {
            history::queue::run(host, &entry, &mut guard, message, initial, &cancel).await
        } else {
            result
        };
        let mut view = guard?;
        if view.running.is_none() && view.leases.is_empty() {
            let released = view.release(host).await.is_some();
            if !released && !turn && !delivery {
                return None;
            }
            // 除映射和当前请求外没有等待者，才可移除串行队列。
            if released && Rc::strong_count(&entry) == 2 {
                self.tasks.borrow_mut().remove(&key);
            }
        }
        drop(view);
        // 客户端收到终态后可立即提交下一条。先完成历史和视图租约释放，活动期间仍用 try_lock 拒绝并发提交。
        if turn || delivery {
            let frame = result?;
            if !frame.is_null() {
                host.send(frame).ok()?;
            }
            return Some(Value::Null);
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
            if view.release(host).await.is_none() {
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
