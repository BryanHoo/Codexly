use super::*;
use crate::agents::Catalog;
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::Rc,
};
use tokio::sync::Mutex;

type Key = (String, String);

#[derive(Default)]
pub(crate) struct Views {
    tasks: RefCell<HashMap<Key, Rc<Mutex<View>>>>,
    closing: RefCell<HashSet<String>>,
    retained: Cell<usize>,
}

#[derive(Default)]
pub(super) struct View {
    leases: HashSet<String>,
    cache: Option<(String, String)>,
}

impl View {
    pub(super) async fn acquire(&mut self, host: &Host, key: String) -> Option<bool> {
        if let Some((held, _)) = &self.cache {
            return (held == &key).then_some(true);
        }
        let owner = Catalog::claim(host, &key).await.ok()?;
        self.cache = owner.map(|owner| (key, owner));
        Some(self.cache.is_some())
    }

    async fn release(&mut self, host: &Host) -> Option<()> {
        if let Some((key, owner)) = &self.cache {
            Catalog::release(host, key, owner).await.ok()?;
            self.cache = None;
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
        if method == "attachment.export" {
            return history::attachments::export(host, self, scope, params, id, &cancel).await;
        }
        if method == "task.read" {
            return history::read(host, self, scope, params, id, cancel).await;
        }
        if method == "session.config.read" {
            if params.as_object()?.len() != 1
                || scope["runtimeWorkspaceRoots"].as_array()?.len() != 1
            {
                return None;
            }
            let task = metadata(host, scope, id, &cancel).await?;
            let cwd = authorized_directory(host, scope, Some(absolute(&task["cwd"])?)).await?;
            // 只恢复已绑定且空闲的会话。其他宿主持有缓存时不能争抢原生写入权。
            if task["status"] != "idle" || task["sessionId"].as_str()?.is_empty() {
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
            return host
                .agents
                .restore_session(host, &task, &key, &cwd, &cancel, None)
                .await
                .ok();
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
        if self.closing.borrow().contains(project) {
            return None;
        }
        let key = (project.to_owned(), id.to_owned());
        // 先登记再等目录回执，避免迟到的 retain 越过 release。不同任务可并行读盘。
        let entry = self
            .tasks
            .borrow_mut()
            .entry(key.clone())
            .or_default()
            .clone();
        let mut view = entry.lock().await;
        let result = view.apply(host, method, scope, params, id, cancel).await;
        if view.leases.is_empty() {
            view.release(host).await?;
            // 除映射和当前请求外没有等待者，才可移除串行队列。
            if Rc::strong_count(&entry) == 2 {
                self.tasks.borrow_mut().remove(&key);
            }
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
            if view.release(host).await.is_none() {
                ok = false;
                continue;
            }
            if !view.leases.is_empty() {
                self.retained.set(self.retained.get() - 1);
            }
            self.tasks.borrow_mut().remove(&key);
        }
        self.closing.borrow_mut().remove(project);
        ok.then(|| json!(project))
    }
}
