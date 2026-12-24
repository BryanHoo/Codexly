use super::*;
use agent_client_protocol::{
    Agent,
    v1::{ConnectionTo, schema::ListSessionsRequest},
};
use codexly_service::{encoding::encode_lower_hex, local_catalog::project_path};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, rc::Rc, time::Duration};
use tokio::time::timeout;

const MAX_SESSIONS: usize = 100_000;
const MAX_CURSORS: usize = 10_000;

#[derive(Default)]
struct Projects {
    exact: HashMap<String, Option<String>>,
    resolved: HashMap<String, Option<String>>,
    aliases: Option<HashMap<String, Option<String>>>,
}

impl Projects {
    fn new(rows: &Value) -> Result<Self> {
        let mut projects = Self::default();
        for project in rows.as_array().ok_or(FAILED)? {
            let path = project["path"].as_str().ok_or(FAILED)?;
            let id = project["id"].as_str().ok_or(FAILED)?;
            projects
                .exact
                .entry(path.to_owned())
                .and_modify(|stored| *stored = None)
                .or_insert_with(|| Some(id.to_owned()));
        }
        Ok(projects)
    }

    async fn resolve(resolved: &mut HashMap<String, Option<String>>, path: &str) -> Option<String> {
        if let Some(root) = resolved.get(path) {
            return root.clone();
        }
        let root = if Path::new(path).is_absolute() {
            tokio::fs::canonicalize(path)
                .await
                .ok()
                .map(|p| project_path(&p))
        } else {
            None
        };
        resolved.insert(path.to_owned(), root.clone());
        root
    }

    async fn workspace(&mut self, cwd: String) -> (String, Option<String>) {
        // 原路径精确匹配时不访问磁盘，项目离线也能恢复。别名只在本轮导入内复用。
        if let Some(id) = self.exact.get(&cwd) {
            return (cwd, id.clone());
        }
        if self.exact.is_empty() {
            return (cwd, None);
        }
        let Some(path) = Self::resolve(&mut self.resolved, &cwd).await else {
            return (cwd, None);
        };
        if self.aliases.is_none() {
            let mut aliases = HashMap::new();
            for (key, project) in &self.exact {
                if let Some(root) = Self::resolve(&mut self.resolved, key).await {
                    aliases
                        .entry(root)
                        .and_modify(|id| *id = None)
                        .or_insert_with(|| project.clone());
                }
            }
            self.aliases = Some(aliases);
        }
        match self.aliases.as_ref().and_then(|map| map.get(&path)) {
            Some(Some(id)) => (path, Some(id.clone())),
            _ => (cwd, None),
        }
    }
}

fn bindings(engine: &str, tasks: Value, background: Value) -> Result<HashMap<String, bool>> {
    let rows = tasks
        .as_array()
        .filter(|rows| rows.len() <= MAX_SESSIONS)
        .ok_or(FAILED)?;
    let mut known = HashMap::new();
    for row in rows {
        if row["provider"] == engine
            && let Some(id) = row["sessionId"].as_str()
        {
            let imported = row["id"].as_str().ok_or(FAILED)?.starts_with("acp-import-");
            // 同一会话若还存在手工绑定，后台清理不能将其隐藏。
            known
                .entry(id.to_owned())
                .and_modify(|value| *value &= imported)
                .or_insert(imported);
        }
    }
    for id in background.as_array().ok_or(FAILED)? {
        known.insert(id.as_str().ok_or(FAILED)?.to_owned(), false);
    }
    Ok(known)
}

pub(super) enum Trigger {
    Manual,
    Defaults,
    Snapshot,
}

pub(super) async fn import(
    host: &Host,
    cx: &ConnectionTo<Agent>,
    engine: &str,
    trigger: Trigger,
) -> Result<()> {
    // 快照探测可在设置响应后继续导入。与显式刷新按引擎串行，失败或取消时允许从首页重试。
    let state = host
        .agents
        .imports
        .borrow_mut()
        .entry(engine.to_owned())
        .or_insert_with(|| Rc::new(Mutex::new(false)))
        .clone();
    let mut done = match trigger {
        // 已有导入时直接释放新快照的进程，避免反复刷新使整组 Agent 排队等待。
        Trigger::Snapshot => match state.try_lock() {
            Ok(guard) => guard,
            Err(_) => return Ok(()),
        },
        _ => state.lock().await,
    };
    if *done && !matches!(trigger, Trigger::Manual) {
        return Ok(());
    }
    let (projects, tasks, background) = tokio::join!(
        host.call("project.list", Value::Null),
        host.call("task.bindings", Value::Null),
        host.call("acp.session.background.list", json!({"engine":engine}))
    );
    let mut projects = Projects::new(&projects.ok_or(FAILED)?)?;
    let mut known = bindings(engine, tasks.ok_or(FAILED)?, background.ok_or(FAILED)?)?;
    let mut cursors = HashSet::new();
    let mut cursor = None;
    let mut count = 0;
    loop {
        let request = ListSessionsRequest::new().cursor(cursor);
        let page = timeout(
            Duration::from_secs(30),
            cx.send_request(request).block_task(),
        )
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
        count += page.sessions.len();
        if count > MAX_SESSIONS {
            return Err(FAILED);
        }
        for session in page.sessions {
            let id: &str = session.session_id.0.as_ref();
            // CodeFree 子代理不进入聊天目录。只修复旧版自动导入的记录，不触碰原生历史。
            if engine == codefree::ENGINE
                && session
                    .meta
                    .as_ref()
                    .and_then(|m| m.get("parentID"))
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                if known.get(id) == Some(&true) {
                    host.call(
                        "acp.session.background",
                        json!({"engine":engine,"sessionId":id}),
                    )
                    .await
                    .ok_or(FAILED)?;
                    known.insert(id.to_owned(), false);
                }
                continue;
            }
            if known.contains_key(id) {
                continue;
            }
            if id.is_empty() || !session.cwd.is_absolute() {
                return Err(FAILED);
            }
            let (cwd, project) = projects
                .workspace(session.cwd.to_str().ok_or(FAILED)?.to_owned())
                .await;
            let timestamp = session
                .updated_at
                .as_deref()
                .and_then(|s| s.parse::<jiff::Timestamp>().ok())
                .map_or(0.0, |t| t.as_millisecond() as f64 / 1000.0);
            // 稳定 ID 与 TS 宿主兼容。task.put 只插入，部分成功后重试也不覆盖用户管理状态。
            let hash = encode_lower_hex(Sha256::digest(id.as_bytes()));
            let task = json!({
                "id":format!("acp-import-{engine}-{hash}"),"provider":engine,"projectId":project,
                "sessionId":id,"cwd":cwd,"title":session.title.unwrap_or_default(),
                "pinned":false,"archived":false,"status":"idle","updatedAt":timestamp
            });
            host.call("task.put", task).await.ok_or(FAILED)?;
            known.insert(id.to_owned(), true);
        }
        let Some(next) = page.next_cursor.filter(|s| !s.is_empty()) else {
            break;
        };
        if cursors.len() >= MAX_CURSORS || !cursors.insert(Sha256::digest(next.as_bytes())) {
            return Err(FAILED);
        }
        cursor = Some(next);
    }
    *done = true;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn history_only_unique_real_paths_inherit_a_project() {
        let root = tempfile::tempdir().unwrap();
        let path = project_path(&root.path().canonicalize().unwrap());
        let alias = format!("{path}/.");
        let exact = json!({"id":"a","path":path});
        let mut projects = Projects::new(&json!([exact])).unwrap();
        assert_eq!(
            projects.workspace(alias.clone()).await,
            (path.clone(), Some("a".into()))
        );
        let mut ambiguous =
            Projects::new(&json!([exact,{"id":"b","path":format!("{path}/")}])).unwrap();
        assert_eq!(ambiguous.workspace(alias.clone()).await, (alias, None));
        assert_eq!(
            ambiguous.workspace(path.clone()).await,
            (path, Some("a".into()))
        );
    }
}
