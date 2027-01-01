//! 单条项目事件连接声明当前查看的任务集合。连接关闭、过期或被撤销时仅释放本连接的租约。
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    task_views: Vec<String>,
}

pub(super) struct Subscription {
    state: App,
    project: String,
    selected: Option<watch::Sender<Vec<String>>>,
}

impl Subscription {
    pub(super) fn new(state: &App, project: &str) -> Self {
        Self {
            state: state.clone(),
            project: project.to_owned(),
            selected: None,
        }
    }

    pub(super) fn update(&mut self, text: &str) {
        let Ok(Selection { task_views }) = serde_json::from_str(text) else {
            return;
        };
        if task_views.len() > 64 || task_views.iter().any(|id| id.is_empty() || id.len() > 256) {
            return;
        }
        if let Some(selected) = &self.selected {
            selected.send_if_modified(|previous| {
                if *previous == task_views {
                    return false;
                }
                *previous = task_views;
                true
            });
        } else if !task_views.is_empty() {
            // 仅查看侧栏的连接不启动工作协程。缓慢的目录查询不能阻塞增量和心跳，只保留最新选择。
            let Some(lease) = self.state.activity.enter() else {
                return;
            };
            let (tx, rx) = watch::channel(task_views);
            self.selected = Some(tx);
            let state = self.state.clone();
            let project = self.project.clone();
            tokio::spawn(async move {
                let _lease = lease;
                observe(state, project, rx).await;
            });
        }
    }
}

async fn observe(state: App, project: String, mut selection: watch::Receiver<Vec<String>>) {
    let lease = uuid::Uuid::new_v4().to_string();
    let params = |task: &str| json!({"taskId":task, "leaseId":lease});
    let mut active = HashMap::<String, Value>::new();
    loop {
        let closed = selection.has_changed().is_err();
        let target = if closed {
            Vec::new()
        } else {
            selection.borrow_and_update().clone()
        };
        // 每条连接最多 64 个任务，只处理差集。连接关闭也走相同的释放路径。
        for (task, scope) in active.extract_if(|task, _| !target.contains(task)) {
            let _ = host::call(&state, "task.release", params(&task), scope).await;
        }
        if closed {
            return;
        }
        for task in target {
            if selection.has_changed().unwrap_or(true) {
                break;
            }
            if active.contains_key(&task) {
                continue;
            }
            // 复用读历史时的目录、项目和工作区校验。客户端无法指定租约或为其他入口保留任务。
            let Ok((scope, _)) = tasks::catalog_scope(&state, &project, &task).await else {
                continue;
            };
            if host::call(&state, "task.retain", params(&task), scope.clone())
                .await
                .is_ok()
            {
                active.insert(task, scope);
            }
        }
        // 等待最后一次 retain 的回执后再清理，断线不能在登记和释放之间丢失租约。
        let _ = selection.changed().await;
    }
}
