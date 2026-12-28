use sha2::{Digest, Sha256};
use std::path::PathBuf;

use crate::{
    local_catalog::{CatalogError, LocalCatalog, sidebar::map_project},
    workspace,
};

/// 项目与工作树授权只依赖应用目录及本地 Git，不依赖任何引擎进程或凭据。
#[derive(Debug, thiserror::Error)]
pub enum RootError {
    #[error("project not found")]
    Missing,
    #[error("invalid project root")]
    Invalid,
    #[error(transparent)]
    Catalog(#[from] CatalogError),
}

/// 根标识沿用 Web 的路径摘要。项目重关联或切换工作树时，旧标识不能选中新目录。
pub fn root_id(path: &str) -> String {
    crate::encoding::encode_lower_hex(&Sha256::digest(path.as_bytes())[..16])
}

pub async fn resolve(
    catalog: &LocalCatalog,
    project_id: &str,
    root_path: &str,
) -> Result<(PathBuf, String), RootError> {
    let row = catalog
        .call("project.read", serde_json::json!({"id": project_id}))
        .await?;
    resolve_row(&row, root_path).await
}

// 已为宿主路由读取项目时，工作树校验使用同一份快照，避免重关联期间读到两个不同的项目根。
pub(crate) async fn resolve_row(
    row: &serde_json::Value,
    root_path: &str,
) -> Result<(PathBuf, String), RootError> {
    if row.is_null() {
        return Err(RootError::Missing);
    }
    let project = map_project(row)?;
    let canonical = workspace::canonical_root(root_path)
        .await
        .map_err(|_| RootError::Invalid)?;
    if let Some(root) = project.roots.iter().find(|root| root.path == root_path) {
        return Ok((canonical, root.id.clone()));
    }
    // 同一路径可有多种本机写法，比较真实路径后再检查已登记的 Git 工作树。
    for root in &project.roots {
        if workspace::canonical_root(&root.path)
            .await
            .is_ok_and(|registered| registered == canonical)
        {
            return Ok((canonical, root.id.clone()));
        }
    }
    for root in project.roots {
        if workspace::switch_worktree(std::path::Path::new(&root.path), None, root_path)
            .await
            .is_ok()
        {
            let id = root_id(&crate::local_catalog::project_path(&canonical));
            return Ok((canonical, id));
        }
    }
    Err(RootError::Invalid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn authorizes_equivalent_non_git_root_paths_for_file_listing() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("workspace");
        tokio::fs::create_dir(&root).await.unwrap();
        tokio::fs::write(root.join("README.md"), "# Plain project\n")
            .await
            .unwrap();
        let catalog = LocalCatalog::at(&directory.path().join("data")).unwrap();
        let project = catalog
            .add_project(vec![root.to_str().unwrap().to_owned()])
            .await
            .unwrap();
        // 延续公开的路径摘要契约，项目列表和文件搜索必须返回相同的根标识。
        let id = &project.roots[0].id;
        assert!(id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()));
        let mut paths = vec![root.join(".").to_str().unwrap().to_owned()];
        #[cfg(windows)]
        paths.extend([
            root.to_str().unwrap().replace('\\', "/"),
            root.to_str().unwrap().to_lowercase(),
        ]);
        for path in paths.drain(..) {
            let (resolved, root_id) = resolve(&catalog, &project.id, &path)
                .await
                .unwrap_or_else(|error| panic!("{path}: {error}"));
            assert_eq!(root_id, project.roots[0].id);
            let tree = workspace::list_project_files(&resolved, None)
                .await
                .unwrap();
            assert_eq!(tree.entries[0].path, "README.md");
        }
        let child = root.join("child");
        tokio::fs::create_dir(&child).await.unwrap();
        assert!(
            resolve(&catalog, &project.id, child.to_str().unwrap())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn authorizes_local_project_without_codex_and_rejects_unrelated_paths() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("workspace");
        let unrelated = directory.path().join("unrelated");
        tokio::fs::create_dir(&root).await.unwrap();
        tokio::fs::create_dir(&unrelated).await.unwrap();
        let catalog = LocalCatalog::at(&directory.path().join("data")).unwrap();
        let project = catalog
            .add_project(vec![root.to_str().unwrap().to_owned()])
            .await
            .unwrap();
        let resolved = resolve(&catalog, &project.id, &project.roots[0].path)
            .await
            .unwrap();
        assert_eq!(resolved.0, std::fs::canonicalize(&root).unwrap());
        assert!(
            resolve(&catalog, &project.id, unrelated.to_str().unwrap())
                .await
                .is_err()
        );
        assert!(
            resolve(&catalog, "missing", root.to_str().unwrap())
                .await
                .is_err()
        );
    }
}
