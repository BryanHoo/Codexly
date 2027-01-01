use crate::{
    acp_workspace::{Access, Error},
    local_catalog::{LocalCatalog, project_path},
    project_root::RootError,
    temporary_workspace, temporary_workspace_settings,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::sync::Mutex;

/// 旧版创建键仅用于定位升级前已落盘的任务和计划回执。
pub fn legacy_id(project: &str, key: &str) -> String {
    format!(
        "acp-{}",
        crate::encoding::encode_lower_hex(submission_digest(project, key))
    )
}

pub(crate) fn submission_digest(project: &str, key: &str) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update((project.len() as u64).to_be_bytes());
    digest.update(project.as_bytes());
    digest.update(key.as_bytes());
    digest.finalize().into()
}

// 临时目录绑定至任务落库之前不能被另一端清理。普通项目任务不需要这把锁。
static CREATION: Mutex<()> = Mutex::const_new(());

/// 创建空任务、发送首条消息和计划投递共用同一个插入点。调用方只能提供服务端派生的 ID。
pub async fn create(
    access: &Access<'_>,
    catalog: &LocalCatalog,
    project: &str,
    engine: &str,
    id: &str,
    workspace_path: Option<&str>,
) -> Result<Value, Error> {
    if !crate::valid_agent_engine(engine)
        || project.is_empty()
        || project.len() > 1024
        || id.is_empty()
        || id.len() > 256
    {
        return Err(Error::Conflict);
    }
    let _guard;
    let managed = if let ("temporary", Access::Managed(directory)) = (project, access) {
        if workspace_path.is_some() {
            return Err(Error::Temporary);
        }
        _guard = CREATION.lock().await;
        Some(*directory)
    } else {
        None
    };
    let existing = catalog
        .call("task.read", json!({"id":id,"forCreation":true}))
        .await
        .map_err(RootError::Catalog)?;
    if existing["creationConflict"] == true {
        return Err(Error::Conflict);
    }
    let cwd = if let Some(directory) = managed {
        // 删除标记须在分配受管目录之前检查，避免迟到的重试留下空目录。
        workspace(directory, id)
            .await?
            .to_string_lossy()
            .into_owned()
    } else {
        project_path(&access.resolve(catalog, project, workspace_path).await?.1)
    };
    let task = if existing.is_null() {
        // 首次写入不覆盖已有任务。并发插入胜出者的目录和提供商也要重新核对。
        let task = json!({"id":id,"provider":engine,"projectId":(project!="temporary").then_some(project),
            "cwd":cwd,"sessionId":null,"title":"","status":"idle",
            "pinned":false,"archived":false,"updatedAt":jiff::Timestamp::now().as_second()});
        catalog
            .call("task.put", task)
            .await
            .map_err(RootError::Catalog)?
    } else {
        existing
    };
    if task["provider"] != engine
        || crate::local_catalog::sidebar::task_project_id(&task).ok() != Some(project)
        || task["cwd"] != cwd
    {
        return Err(Error::Conflict);
    }
    Ok(task)
}

async fn workspace(directory: &Path, id: &str) -> Result<PathBuf, Error> {
    if let Some(path) = temporary_workspace_settings::task_workspace(directory, id)
        .await
        .map_err(|_| Error::Temporary)?
    {
        return temporary_workspace::canonical_workspace(directory, &path)
            .await
            .map_err(|_| Error::Temporary);
    }
    let pending = temporary_workspace::create(directory)
        .await
        .map_err(|_| Error::Temporary)?;
    match temporary_workspace::bind_task(directory, &pending, id).await {
        Ok(path) => Ok(path),
        Err(_) => {
            // 不能删除同名的既有目录，只撤销本次尚未绑定的目录。
            temporary_workspace::remove(directory, &pending)
                .await
                .map_err(|_| Error::Temporary)?;
            Err(Error::Conflict)
        }
    }
}

/// 只有最后一个引用已删除且索引仍指向原目录时才清理，旧外部工作区和被替换的链接一律跳过。
pub async fn release(directory: &Path, catalog: &LocalCatalog, cwd: &str) -> Result<(), Error> {
    let path = Path::new(cwd);
    let _guard = CREATION.lock().await;
    let path = match temporary_workspace::canonical_workspace(directory, path).await {
        Ok(path) => path,
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::PermissionDenied
                    | std::io::ErrorKind::NotFound
                    | std::io::ErrorKind::InvalidInput
            ) =>
        {
            return Ok(());
        }
        Err(_) => return Err(Error::Temporary),
    };
    if catalog
        .call("task.workspaceUsed", json!({"cwd":cwd}))
        .await
        .map_err(RootError::Catalog)?
        == false
    {
        temporary_workspace::remove(directory, &path)
            .await
            .map_err(|_| Error::Temporary)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::acp_workspace::{Access, Error};
    use crate::local_catalog::LocalCatalog;
    use serde_json::json;
    use std::path::Path;
    async fn create(
        directory: &Path,
        catalog: &LocalCatalog,
        project: &str,
        engine: &str,
        key: &str,
    ) -> Result<serde_json::Value, Error> {
        create_with_workspace(directory, catalog, project, engine, key, None).await
    }
    async fn create_with_workspace(
        directory: &Path,
        catalog: &LocalCatalog,
        project: &str,
        engine: &str,
        key: &str,
        path: Option<&str>,
    ) -> Result<serde_json::Value, Error> {
        super::create(
            &Access::Managed(directory),
            catalog,
            project,
            engine,
            &super::legacy_id(project, key),
            path,
        )
        .await
    }
    #[tokio::test]
    async fn creation_should_preserve_authorized_workspace_and_reject_changes() {
        let root = tempfile::tempdir().unwrap();
        let project_root = root.path().join("project");
        let outside = root.path().join("outside");
        std::fs::create_dir(&project_root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let catalog = LocalCatalog::at(&root.path().join("data")).unwrap();
        let project = catalog
            .add_project(vec![project_root.to_str().unwrap().into()])
            .await
            .unwrap();
        let task = create_with_workspace(
            root.path(),
            &catalog,
            &project.id,
            "acp-antigravity-acp",
            "root",
            Some(project_root.to_str().unwrap()),
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::canonicalize(task["cwd"].as_str().unwrap()).unwrap(),
            std::fs::canonicalize(&project_root).unwrap()
        );
        assert!(
            create_with_workspace(
                root.path(),
                &catalog,
                &project.id,
                "acp-antigravity-acp",
                "bad",
                Some(outside.to_str().unwrap())
            )
            .await
            .is_err()
        );
        assert!(
            create_with_workspace(
                root.path(),
                &catalog,
                "temporary",
                "acp-antigravity-acp",
                "bad",
                Some(project_root.to_str().unwrap())
            )
            .await
            .is_err()
        );
        let git = |args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .current_dir(&project_root)
                    .args(args)
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        };
        git(&["init"]);
        git(&[
            "-c",
            "user.name=ACP",
            "-c",
            "user.email=acp@example.test",
            "commit",
            "--allow-empty",
            "-m",
            "init",
        ]);
        let worktree = root.path().join("worktree");
        git(&[
            "worktree",
            "add",
            "-b",
            "acp-test",
            worktree.to_str().unwrap(),
        ]);
        let scoped = create_with_workspace(
            root.path(),
            &catalog,
            &project.id,
            "acp-antigravity-acp",
            "tree",
            Some(worktree.to_str().unwrap()),
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::canonicalize(scoped["cwd"].as_str().unwrap()).unwrap(),
            std::fs::canonicalize(&worktree).unwrap()
        );
        assert!(
            create_with_workspace(
                root.path(),
                &catalog,
                &project.id,
                "acp-antigravity-acp",
                "tree",
                Some(project_root.to_str().unwrap())
            )
            .await
            .is_err()
        );
    }
    #[tokio::test]
    async fn creation_should_reuse_identity_and_reject_engine_changes() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        catalog.call("project.put",json!({"id":"p","name":"项目","path":root.path().to_string_lossy(),"createdAt":"2026-11-10T00:00:00Z"})).await.unwrap();
        assert!(
            create(root.path(), &catalog, "p", "unsupported", "new")
                .await
                .is_err()
        );
        let a = create(root.path(), &catalog, "p", "codex", "same")
            .await
            .unwrap();
        let b = create(root.path(), &catalog, "p", "codex", "same")
            .await
            .unwrap();
        assert_eq!(a["id"], b["id"]);
        assert!(
            create(root.path(), &catalog, "p", "acp-antigravity-acp", "same")
                .await
                .is_err()
        );
    }
    #[tokio::test]
    async fn temporary_creation_should_bind_one_workspace_and_retry_without_duplication() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        let a = create(
            root.path(),
            &catalog,
            "temporary",
            "acp-antigravity-acp",
            "same",
        )
        .await
        .unwrap();
        let b = create(
            root.path(),
            &catalog,
            "temporary",
            "acp-antigravity-acp",
            "same",
        )
        .await
        .unwrap();
        assert_eq!(a, b);
        crate::temporary_workspace::canonical_workspace(
            root.path(),
            std::path::Path::new(a["cwd"].as_str().unwrap()),
        )
        .await
        .unwrap();
        assert!(a["projectId"].is_null());
        assert!(a["sessionId"].is_null());
        assert_eq!(
            std::path::Path::new(a["cwd"].as_str().unwrap())
                .file_name()
                .unwrap(),
            a["id"].as_str().unwrap()
        );
        assert_eq!(
            std::fs::read_dir(root.path().join("temporary-workspaces"))
                .unwrap()
                .count(),
            1
        );
    }
    #[tokio::test]
    async fn deleting_a_fork_keeps_the_workspace_until_the_last_reference() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        let mut parent = create(root.path(), &catalog, "temporary", "codex", "parent")
            .await
            .unwrap();
        let cwd = parent["cwd"].as_str().unwrap().to_owned();
        let stale = parent.clone();
        let id = parent["id"].take();
        parent["id"] = json!("fork");
        catalog.call("task.put", parent).await.unwrap();
        let keep = Path::new(&cwd).join("note");
        std::fs::write(&keep, "data").unwrap();
        catalog.call("task.remove", json!({"id":id})).await.unwrap();
        super::release(root.path(), &catalog, &cwd).await.unwrap();
        assert_eq!(std::fs::read_to_string(&keep).unwrap(), "data");
        catalog
            .call("task.remove", json!({"id":"fork"}))
            .await
            .unwrap();
        super::release(root.path(), &catalog, &cwd).await.unwrap();
        // 另一个入口已经预检或刚从断线恢复，也不能重建已删目录和任务。
        assert!(catalog.call("task.put", stale).await.unwrap().is_null());
        assert!(matches!(
            create(root.path(), &catalog, "temporary", "codex", "parent").await,
            Err(Error::Conflict)
        ));
        assert!(!Path::new(&cwd).exists());
        super::release(root.path(), &catalog, root.path().to_str().unwrap())
            .await
            .unwrap();
        assert!(root.path().exists());
    }

    #[tokio::test]
    async fn failed_catalog_write_should_preserve_workspace_for_the_same_retry() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        catalog
            .call("task.read", json!({"id":"initialise"}))
            .await
            .unwrap();
        let db = rusqlite::Connection::open(root.path().join(crate::app_data_migration::DATABASE))
            .unwrap();
        db.execute_batch("CREATE TRIGGER fail_acp_creation BEFORE INSERT ON managed_tasks BEGIN SELECT RAISE(FAIL,'fixture'); END;").unwrap();
        assert!(
            create(root.path(), &catalog, "temporary", "codex", "retry")
                .await
                .is_err()
        );
        let workspace = std::fs::read_dir(root.path().join("temporary-workspaces"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        db.execute_batch("DROP TRIGGER fail_acp_creation").unwrap();
        let task = create(root.path(), &catalog, "temporary", "codex", "retry")
            .await
            .unwrap();
        assert_eq!(
            std::fs::canonicalize(task["cwd"].as_str().unwrap()).unwrap(),
            std::fs::canonicalize(workspace).unwrap()
        );
        assert_eq!(
            std::fs::read_dir(root.path().join("temporary-workspaces"))
                .unwrap()
                .count(),
            1
        );
    }
    #[tokio::test]
    async fn unbound_creation_failure_should_preserve_existing_directory() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        let id = super::legacy_id("temporary", "collision");
        let existing = root.path().join("temporary-workspaces").join(&id);
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::write(existing.join("keep"), "user data").unwrap();
        assert!(
            create(root.path(), &catalog, "temporary", "codex", "collision")
                .await
                .is_err()
        );
        assert_eq!(
            std::fs::read_to_string(existing.join("keep")).unwrap(),
            "user data"
        );
        assert_eq!(
            std::fs::read_dir(root.path().join("temporary-workspaces"))
                .unwrap()
                .count(),
            1
        );
        assert!(
            catalog
                .call("task.read", json!({"id":id}))
                .await
                .unwrap()
                .is_null()
        );
    }
}
