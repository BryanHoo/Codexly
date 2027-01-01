use super::*;
use futures_util::{StreamExt, stream};
use std::collections::HashSet;

async fn missing_directory(path: &str) -> bool {
    match tokio::fs::metadata(path).await {
        Ok(metadata) => !metadata.is_dir(),
        Err(error) => matches!(
            error.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
        ),
    }
}

pub async fn check_root(mut project: Project) -> Project {
    // 离线网络盘不能拖住整个侧栏；超时或权限不足都不能当成目录已丢失。
    project.roots[0].missing = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        missing_directory(&project.roots[0].path),
    )
    .await
    .unwrap_or(false);
    project
}

use crate::sidebar::{AgentTask, AgentTaskPage, ListTasksInput, Project, ProjectPage, ProjectRoot};

pub fn map_project(value: &Value) -> Result<Project, CatalogError> {
    // 旧项目可能保存 Windows 扩展路径，根标识必须由与新登记项目相同的路径生成。
    let path = project_path(Path::new(string(value, "path")?));
    Ok(Project {
        id: string(value, "id")?.to_owned(),
        name: string(value, "name")?.to_owned(),
        created_at: string(value, "createdAt")?.to_owned(),
        roots: vec![ProjectRoot {
            id: crate::project_root::root_id(&path),
            missing: false,
            path,
        }],
    })
}
/// 目录以显式 null 表示临时任务，缺失或畸形的项目字段不能自动取得临时工作区权限。
pub(crate) fn task_project_id(row: &Value) -> Result<&str, CatalogError> {
    match row.get("projectId") {
        Some(Value::Null) => Ok("temporary"),
        Some(Value::String(id)) if !id.is_empty() && id != "temporary" => Ok(id),
        _ => Err(CatalogError::InvalidMessage),
    }
}

// 重命名校验与目录、历史快照使用相同的展示标题，未命名任务可能显示首条消息预览。
pub fn task_title(value: &Value) -> Result<&str, CatalogError> {
    match string(value, "title")? {
        "" => Ok(value["preview"]
            .as_str()
            .filter(|value| !value.is_empty())
            .unwrap_or("新聊天")),
        title => Ok(title),
    }
}

pub fn map_task(value: &Value) -> Result<AgentTask, CatalogError> {
    let seconds = value["updatedAt"]
        .as_f64()
        .ok_or(CatalogError::InvalidMessage)?;
    Ok(AgentTask {
        engine: (value["provider"] != "codex")
            .then(|| string(value, "provider").unwrap_or_default().to_owned()),
        id: string(value, "id")?.to_owned(),
        project_id: value["projectId"]
            .as_str()
            .unwrap_or("temporary")
            .to_owned(),
        title: task_title(value)?.to_owned(),
        pinned: value["pinned"] == true,
        updated_at: jiff::Timestamp::from_second(seconds as i64)
            .map_err(|_| CatalogError::InvalidMessage)?
            .to_string()
            .replace('Z', "+00:00"),
        workspace_path: Some(string(value, "cwd")?.to_owned()),
    })
}
fn validate_task_query(input: &ListTasksInput) -> Result<(), CatalogError> {
    if input.limit.is_some_and(|v| !(1..=100).contains(&v))
        || input
            .search_term
            .as_ref()
            .is_some_and(|s| s.is_empty() || s.encode_utf16().take(201).count() > 200)
        || input.providers.as_ref().is_some_and(|ids| {
            ids.len() > 256
                || ids.iter().map(String::len).sum::<usize>() + ids.len().saturating_sub(1) > 4096
        })
    {
        return Err(CatalogError::InvalidMessage);
    }
    Ok(())
}

impl LocalCatalog {
    pub async fn project_page(&self) -> Result<ProjectPage, CatalogError> {
        let projects = self.call("project.list", Value::Null).await?;
        let projects = projects
            .as_array()
            .ok_or(CatalogError::InvalidMessage)?
            .iter()
            .map(map_project)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ProjectPage {
            data: stream::iter(projects)
                .map(check_root)
                .buffered(8)
                .collect()
                .await,
            next_cursor: None,
        })
    }
    pub async fn require_project(&self, id: &str) -> Result<(), CatalogError> {
        if id != "temporary" && self.call("project.read", json!({"id":id})).await?.is_null() {
            return Err(CatalogError::ProjectNotFound);
        }
        Ok(())
    }

    pub async fn task_page(&self, input: ListTasksInput) -> Result<AgentTaskPage, CatalogError> {
        validate_task_query(&input)?;
        self.require_project(&input.project_id).await?;
        self.read_task_page(&input).await
    }

    async fn read_task_page(&self, input: &ListTasksInput) -> Result<AgentTaskPage, CatalogError> {
        let mut query = json!({
            "projectId": (input.project_id != "temporary").then_some(&input.project_id),
            "archived": input.archived,
            "completed": input.completed,
            "cursor": input.cursor,
            "limit": input.limit,
            "pinned": input.pinned,
            "searchTerm": input.search_term,
        });
        if let Some(providers) = &input.providers {
            query["providers"] = json!(providers);
        }
        let page = self.call("task.list", query).await?;
        let data = page["data"]
            .as_array()
            .ok_or(CatalogError::StateUnavailable)?
            .iter()
            .map(map_task)
            .collect::<Result<Vec<_>, _>>()?;
        if data.iter().any(|task| task.project_id != input.project_id) {
            return Err(CatalogError::InvalidMessage);
        }
        Ok(AgentTaskPage {
            data,
            next_cursor: page["nextCursor"].as_str().map(str::to_owned),
        })
    }

    /// 完整目录只返回元数据。先收齐再交付，不能把截断或循环的分页当作完整的归档删除范围。
    pub async fn task_catalog(
        &self,
        mut input: ListTasksInput,
    ) -> Result<Vec<AgentTask>, CatalogError> {
        validate_task_query(&input)?;
        self.require_project(&input.project_id).await?;
        let mut data = Vec::new();
        let mut seen = HashSet::new();
        let mut cursors = HashSet::new();
        input.limit = Some(100);
        for _ in 0..1000 {
            let page = self.read_task_page(&input).await?;
            for task in page.data {
                // 跨页期间可能更新任务，优先保留先出现的较新条目。
                if seen.insert(task.id.clone()) {
                    data.push(task);
                }
            }
            if data.len() > 10_000 {
                return Err(CatalogError::StateUnavailable);
            }
            let Some(next) = page.next_cursor else {
                return Ok(data);
            };
            if !cursors.insert(next.clone()) {
                break;
            }
            input.cursor = Some(next);
        }
        Err(CatalogError::StateUnavailable)
    }

    pub async fn owned_task(&self, project_id: &str, task_id: &str) -> Result<Value, CatalogError> {
        let task = self.call("task.read", json!({"id":task_id})).await?;
        if task["id"] != task_id || task_project_id(&task)? != project_id {
            return Err(CatalogError::InvalidMessage);
        }
        Ok(task)
    }
    /// 先检查归属再读快照。读取期间另一端可能归档或删除任务，返回给页面前必须再次确认。
    pub async fn read_navigable<T>(
        &self,
        project: &str,
        task: &str,
        read: impl Future<Output = T>,
    ) -> Result<Option<T>, CatalogError> {
        let visible = || async {
            match self.owned_task(project, task).await {
                Ok(row) => Ok(row["archived"] == false),
                Err(CatalogError::InvalidMessage) => Ok(false),
                Err(e) => Err(e),
            }
        };
        if !visible().await? {
            return Ok(None);
        }
        let snapshot = read.await;
        Ok(visible().await?.then_some(snapshot))
    }

    pub async fn rename_project(
        &self,
        current: &Value,
        name: &str,
    ) -> Result<Project, CatalogError> {
        let row = self
            .call(
                "project.rename",
                json!({"id":current["id"],"name":name,"current":current}),
            )
            .await?;
        if row.is_null() {
            return Err(CatalogError::ProjectNotFound);
        }
        Ok(check_root(map_project(&row)?).await)
    }

    pub async fn relink_project(
        &self,
        current: &Value,
        target: &Path,
    ) -> Result<Project, CatalogError> {
        if !target.is_absolute() || !tokio::fs::metadata(target).await.is_ok_and(|m| m.is_dir()) {
            return Err(CatalogError::InvalidMessage);
        }
        // 使用调用方已校验过的原路径做条件更新，避免另一窗口更改关联后覆盖新路径。
        let id = string(current, "id")?;
        let old = string(current, "path")?;
        map_project(
            &self
                .call(
                    "project.relink",
                    json!({"id":id,"old":old,"path":project_path(target),"current":current}),
                )
                .await?,
        )
    }

    pub async fn add_project(&self, paths: Vec<String>) -> Result<Project, CatalogError> {
        if paths.len() != 1 {
            return Err(CatalogError::InvalidMessage);
        }
        let path = tokio::fs::canonicalize(&paths[0])
            .await
            .map_err(|_| CatalogError::InvalidMessage)?;
        if !tokio::fs::metadata(&path)
            .await
            .map_err(|_| CatalogError::InvalidMessage)?
            .is_dir()
        {
            return Err(CatalogError::InvalidMessage);
        }
        let path = project_path(&path);
        let name = Path::new(&path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&path);
        map_project(&self.call("project.register",json!({"id":format!("project-{}",uuid::Uuid::new_v4()),"path":path,"name":name,"createdAt":jiff::Timestamp::now().to_string().replace('Z', "+00:00")})).await?)
    }

    pub async fn completed_tasks(&self, input: &Value) -> Result<Value, CatalogError> {
        let ids = input["projectIds"]
            .as_array()
            .filter(|v| v.len() <= 100)
            .ok_or(CatalogError::InvalidMessage)?;
        let cursor = match input.get("cursor") {
            Some(value) => Some(value.as_object().ok_or(CatalogError::InvalidMessage)?),
            None => None,
        };
        if cursor.is_some_and(|c| c.len() != ids.len())
            || input
                .as_object()
                .is_none_or(|v| v.len() != 1 + usize::from(cursor.is_some()))
        {
            return Err(CatalogError::InvalidMessage);
        }
        let mut active = Vec::new();
        let mut next = serde_json::Map::new();
        for id in ids {
            let id = id
                .as_str()
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
                .ok_or(CatalogError::InvalidMessage)?;
            if next.insert(id.to_owned(), Value::Null).is_some() {
                return Err(CatalogError::InvalidMessage);
            }
            let after = if let Some(cursor) = cursor {
                let value = cursor.get(id).ok_or(CatalogError::InvalidMessage)?;
                if value.is_null() {
                    continue;
                }
                Some(
                    value
                        .as_str()
                        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 4096)
                        .ok_or(CatalogError::InvalidMessage)?
                        .to_owned(),
                )
            } else {
                None
            };
            active.push((id, after));
        }
        // SQLite 目录共用同一个连接，依次读取各项目，避免同时占用多个阻塞线程等同一把锁。
        let limit = 10u32.div_ceil(active.len().max(1) as u32);
        let mut tasks = Vec::new();
        for (id, cursor) in active {
            let page = self
                .task_page(ListTasksInput {
                    project_id: id.to_owned(),
                    completed: Some(true),
                    limit: Some(limit),
                    cursor,
                    ..Default::default()
                })
                .await?;
            next[id] = json!(page.next_cursor);
            tasks.extend(page.data);
        }
        tasks.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(json!({"data":tasks,"nextCursor":next.values().any(|v|!v.is_null()).then_some(&next)}))
    }
}
