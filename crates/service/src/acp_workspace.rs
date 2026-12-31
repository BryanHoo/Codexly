//! 两端共用的 ACP 任务目录解析。调用方提供本机授予的访问范围，宿主在执行前再次复核。
use crate::{
    acp_records,
    local_catalog::{LocalCatalog, project_path, sidebar::task_project_id},
    project_root::{self, RootError},
    temporary_workspace_settings as temporary, workspace,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub enum Access<'a> {
    /// 受管工作区只信任私有索引、已确认的会话绑定和当前默认根。
    Managed(&'a Path),
    /// 启动配置允许使用指定范围内的历史工作区。空列表表示本机未限制目录。
    Configured {
        default: &'a Path,
        alias: &'a Path,
        roots: &'a [PathBuf],
    },
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("task identity conflict")]
    Conflict,
    #[error("invalid temporary workspace")]
    Temporary,
    #[error("project root unavailable")]
    Unavailable,
    #[error("path outside the allowed workspace")]
    Outside,
    #[error(transparent)]
    Project(#[from] RootError),
}

pub(crate) fn scope(id: &str, root: &Path) -> Value {
    let kind = if id == "temporary" {
        "temporary"
    } else {
        "project"
    };
    let root = project_path(root);
    json!({"id":id,"kind":kind,"rootPath":root,"runtimeWorkspaceRoots":[root]})
}

// Windows 的 canonicalize 会添加扩展前缀，Web 路径和旧版索引可能只保留普通盘符或 UNC 路径。
fn matches_root(path: &Path, canonical: &Path) -> bool {
    path == canonical || path == Path::new(&project_path(canonical))
}

async fn project(catalog: &LocalCatalog, id: &str) -> Result<Value, RootError> {
    let row = catalog.call("project.read", json!({"id":id})).await?;
    if row["id"] != id
        || row["path"]
            .as_str()
            .is_none_or(|p| !Path::new(p).is_absolute())
    {
        return Err(RootError::Missing);
    }
    Ok(row)
}

impl Access<'_> {
    fn roots(&self) -> &[PathBuf] {
        match self {
            Self::Configured { roots, .. } => roots,
            Self::Managed(_) => &[],
        }
    }

    async fn default_root(&self) -> Result<PathBuf, Error> {
        match self {
            Self::Managed(data) => temporary::read_root(data)
                .await
                .map_err(|_| Error::Temporary),
            Self::Configured { default, .. } => Ok(default.to_path_buf()),
        }
    }

    /// 仅定位项目路由，不授予执行权限。停止请求、释放订阅和本地记录管理不要求工作树仍存在。
    pub async fn project_scope(&self, catalog: &LocalCatalog, id: &str) -> Result<Value, Error> {
        if id == "temporary" {
            return Ok(scope(id, &self.default_root().await?));
        }
        let row = project(catalog, id).await?;
        Ok(scope(
            id,
            Path::new(row["path"].as_str().ok_or(RootError::Missing)?),
        ))
    }

    /// 新任务及预览不能借用历史任务的临时目录授权。只兼容启动时传入的默认目录别名。
    pub async fn resolve(
        &self,
        catalog: &LocalCatalog,
        id: &str,
        path: Option<&str>,
    ) -> Result<(Value, PathBuf), Error> {
        if id == "temporary" {
            let root = self.default_root().await?;
            if let Some(requested) = path.map(Path::new)
                && !matches!(self, Self::Configured { alias, .. } if requested == root || requested == *alias)
            {
                return Err(Error::Temporary);
            }
            if let Self::Managed(_) = self {
                tokio::fs::create_dir_all(&root)
                    .await
                    .map_err(|_| Error::Temporary)?;
            }
            if let Self::Configured { roots, .. } = self {
                let current = workspace::canonical_root(root.to_str().ok_or(Error::Temporary)?)
                    .await
                    .map_err(|_| Error::Temporary)?;
                if !matches_root(&root, &current) || !workspace::allowed_in(roots, &current).await {
                    return Err(Error::Temporary);
                }
            }
            return Ok((scope(id, &root), root));
        }
        let row = project(catalog, id).await?;
        let base = row["path"].as_str().ok_or(RootError::Missing)?;
        let root = workspace::canonical_root(base)
            .await
            .map_err(|_| Error::Unavailable)?;
        if !workspace::allowed_in(self.roots(), &root).await {
            return Err(Error::Outside);
        }
        // 同一项目的任务始终通过项目根路由。只有执行目录和配置预览可以选用已登记的工作树。
        let route = scope(id, &root);
        let Some(path) = path.filter(|path| *path != base) else {
            return Ok((route, root));
        };
        if !Path::new(path).is_absolute() {
            return Err(RootError::Invalid.into());
        }
        let (cwd, _) = project_root::resolve_row(&row, path).await?;
        if !workspace::allowed_in(self.roots(), &cwd).await {
            return Err(Error::Outside);
        }
        Ok((route, cwd))
    }

    pub async fn preview_scope(
        &self,
        catalog: &LocalCatalog,
        id: &str,
        path: Option<&str>,
    ) -> Result<Value, Error> {
        let (_, cwd) = self.resolve(catalog, id, path).await?;
        Ok(scope(id, &cwd))
    }

    /// 必须传入本地目录读取的任务。原始 cwd 参与会话绑定和提交幂等校验，只有授权使用真实路径。
    pub async fn task(
        &self,
        catalog: &LocalCatalog,
        row: &Value,
    ) -> Result<(Value, String), Error> {
        let id = task_project_id(row).map_err(|_| RootError::Invalid)?;
        let cwd = row["cwd"]
            .as_str()
            .filter(|s| Path::new(s).is_absolute())
            .ok_or(RootError::Invalid)?;
        if id != "temporary" {
            let (route, _) = self.resolve(catalog, id, Some(cwd)).await?;
            return Ok((route, cwd.to_owned()));
        }
        let root = workspace::canonical_root(cwd)
            .await
            .map_err(|_| Error::Temporary)?;
        let allowed = match self {
            Self::Configured { roots, .. } => workspace::allowed_in(roots, &root).await,
            Self::Managed(data) => {
                temporary::check_managed(data, Path::new(cwd), &root)
                    .await
                    .is_ok()
                    || (matches_root(Path::new(cwd), &root)
                        && acp_records::confirms_temporary_session(data, row).await)
                    || matches_root(&self.default_root().await?, &root)
            }
        };
        if !allowed {
            return Err(Error::Temporary);
        }
        Ok((scope("temporary", &root), cwd.to_owned()))
    }

    /// 只读历史和管理记录允许降级。目录越界、工作树被替换或验证失败时，不能交给宿主执行。
    pub async fn catalog_scope(
        &self,
        catalog: &LocalCatalog,
        row: &Value,
    ) -> Result<(Value, bool), Error> {
        match self.task(catalog, row).await {
            Ok((route, _)) => Ok((route, false)),
            Err(error @ (Error::Project(RootError::Invalid) | Error::Unavailable))
                if let (Some(id), Some(cwd)) = (row["projectId"].as_str(), row["cwd"].as_str())
                    && id != "temporary"
                    && allowed_missing_worktree(self.roots(), Path::new(cwd)).await =>
            {
                let route = self.project_scope(catalog, id).await?;
                // 项目根本身不可用时，只有已核实缺失的目录就是该根，才能读取本地历史。
                if matches!(error, Error::Unavailable)
                    && route["rootPath"] != project_path(Path::new(cwd))
                {
                    return Err(error);
                }
                Ok((route, true))
            }
            // 桌面端仍可查看未绑定的旧临时聊天，禁止用当前默认目录代替缺失的原目录续聊。
            Err(Error::Temporary)
                if matches!(self, Self::Managed(_)) && row["projectId"].is_null() =>
            {
                Ok((self.project_scope(catalog, "temporary").await?, true))
            }
            Err(error) => Err(error),
        }
    }
}

pub async fn allowed_missing_worktree(roots: &[PathBuf], path: &std::path::Path) -> bool {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return false;
    }
    // 仅缺失的目录可以向上回溯。失效链接也有元数据，不能跳过它去授权上层目录。
    for ancestor in path.ancestors() {
        match tokio::fs::symlink_metadata(ancestor).await {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(_) if ancestor != path => {
                // 先解析最近的现存目录，让盘符前缀、目录别名与白名单使用同一种表示。
                let Ok(parent) = tokio::fs::canonicalize(ancestor).await else {
                    return false;
                };
                return tokio::fs::metadata(&parent).await.is_ok_and(|m| m.is_dir())
                    && workspace::allowed_in(roots, &parent).await;
            }
            _ => return false,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[tokio::test]
    async fn shared_session_requires_matching_binding_and_current_access() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home.path().canonicalize().unwrap();
        let data = cwd.join(".codexly");
        let records = data.join("engines/acp/session-initialization");
        std::fs::create_dir_all(&records).unwrap();
        let catalog = LocalCatalog::at(&data).unwrap();
        let path = project_path(&cwd);
        let task = json!({"id":"web-task","projectId":null,"provider":"acp-antigravity-acp",
            "sessionId":"native-session","cwd":path,"title":"test","pinned":false,"archived":false,
            "updatedAt":1,"status":"idle"});
        catalog.call("task.put", task).await.unwrap();
        let task = catalog.owned_task("temporary", "web-task").await.unwrap();
        assert!(catalog.owned_task("other", "web-task").await.is_err());
        let key = crate::encoding::encode_lower_hex(Sha256::digest(b"web-task"));
        let file = records.join(format!("{key}.json"));
        let record = json!({"version":1,"phase":"done","taskId":task["id"],"projectId":null,
            "provider":task["provider"],"sessionId":task["sessionId"],"cwd":path});
        let desktop = Access::Managed(&data);
        let web = Access::Configured {
            default: &data,
            alias: &data,
            roots: std::slice::from_ref(&cwd),
        };
        let restricted = Access::Configured {
            default: &data,
            alias: &data,
            roots: std::slice::from_ref(&data),
        };
        assert!(desktop.task(&catalog, &task).await.is_err());
        // 旧版 Web 可能未生成初始化日志，仍可恢复授权范围内的历史任务。
        let expected = web.task(&catalog, &task).await.unwrap();
        let mut malformed = task.clone();
        malformed.as_object_mut().unwrap().remove("projectId");
        assert!(web.task(&catalog, &malformed).await.is_err());
        assert_eq!(expected.1, path);
        assert_eq!(
            expected.0,
            json!({"kind":"temporary","id":"temporary","rootPath":path,"runtimeWorkspaceRoots":[path]})
        );
        std::fs::write(&file, record.to_string()).unwrap();
        assert_eq!(desktop.task(&catalog, &task).await.unwrap(), expected);
        assert!(restricted.catalog_scope(&catalog, &task).await.is_err());
        assert!(restricted.task(&catalog, &task).await.is_err());
        assert!(!data.join("temporary-workspace-index").exists());
        assert!(temporary::canonical_workspace(&data, &cwd).await.is_err());
        for access in [&web, &desktop] {
            assert!(
                access
                    .resolve(&catalog, "temporary", Some(&path))
                    .await
                    .is_err()
            );
        }

        for (field, value) in [
            ("taskId", json!("another-task")),
            ("sessionId", json!("another-session")),
            ("provider", json!("codex")),
            ("projectId", json!("project")),
            ("phase", json!("pending")),
            ("cwd", json!(data)),
        ] {
            let mut changed = record.clone();
            changed[field] = value;
            std::fs::write(&file, changed.to_string()).unwrap();
            assert!(desktop.task(&catalog, &task).await.is_err(), "{field}");
        }
        #[cfg(unix)]
        {
            let link = cwd.join("old-workspace");
            std::os::unix::fs::symlink(&cwd, &link).unwrap();
            let mut task = task;
            let mut record = record;
            task["cwd"] = json!(link);
            record["cwd"] = json!(link);
            std::fs::write(file, record.to_string()).unwrap();
            assert!(desktop.task(&catalog, &task).await.is_err());
        }
    }

    #[tokio::test]
    async fn missing_worktree_is_local_only_on_both_clients() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let catalog = LocalCatalog::at(&root.join("data")).unwrap();
        let repo = root.join("repo");
        std::fs::create_dir(&repo).unwrap();
        let project = catalog
            .add_project(vec![project_path(&repo)])
            .await
            .unwrap();
        let missing = root.join("gone");
        let task = json!({"id":"history","projectId":project.id,"cwd":missing});
        let web_root = PathBuf::from(project_path(&root));
        for access in [
            Access::Configured {
                default: &web_root,
                alias: &web_root,
                roots: std::slice::from_ref(&root),
            },
            Access::Managed(&root.join("data")),
        ] {
            assert!(access.resolve(&catalog, "temporary", None).await.is_ok());
            assert!(access.task(&catalog, &task).await.is_err());
            let (route, local) = access.catalog_scope(&catalog, &task).await.unwrap();
            assert!(local);
            assert_eq!(route, scope(&project.id, &repo));
            std::fs::create_dir(&missing).unwrap();
            assert!(access.catalog_scope(&catalog, &task).await.is_err());
            std::fs::remove_dir(&missing).unwrap();
            // 项目根本身消失时，仍能打开本地缓存，但不允许创建任务或续聊。
            let base = json!({"id":"base","projectId":project.id,"cwd":project_path(&repo)});
            std::fs::remove_dir(&repo).unwrap();
            assert!(access.task(&catalog, &base).await.is_err());
            assert!(access.resolve(&catalog, &project.id, None).await.is_err());
            assert_eq!(
                access.catalog_scope(&catalog, &base).await.unwrap(),
                (route, true)
            );
            std::fs::create_dir(&repo).unwrap();
        }
    }
}
