use super::{
    WorkspaceError,
    text_files::{self, SaveTextInput, SavedTextFile, TextFile, TextFileRevision},
};
use std::path::{Path, PathBuf};

fn local_path(path: &Path) -> Result<(), WorkspaceError> {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // 在任何文件系统调用前排除 UNC、设备路径和备用数据流，避免隐式连接远程主机。
        for part in path.components() {
            match part {
                Component::Prefix(p)
                    if !matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) =>
                {
                    return Err(WorkspaceError::InvalidPath);
                }
                Component::Normal(s) if s.to_string_lossy().contains(':') => {
                    return Err(WorkspaceError::InvalidPath);
                }
                _ => {}
            }
        }
    }
    if path
        .components()
        .any(|p| p.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(())
}

/// 仅用于用户主动打开的文件，不参与 Git、索引和目录增删。授权由入口决定。
pub async fn resolve_user_path(
    root: &Path,
    name: &str,
    allow_missing: bool,
) -> Result<PathBuf, WorkspaceError> {
    if name.is_empty() {
        return Err(WorkspaceError::InvalidPath);
    }
    let candidate = user_path(root, name)?;
    // Windows 扩展路径的 join 和 macOS 的 canonicalize 都可能直接消去“文件/..”。
    // 从原始请求核对被消去的目录，避免缺失目录、普通文件或悬空链接被跳过。
    #[cfg(any(windows, target_os = "macos"))]
    {
        let mut parts = Path::new(name).components();
        while let Some(part) = parts.next_back() {
            if part == std::path::Component::ParentDir {
                let prefix = parts
                    .as_path()
                    .to_str()
                    .ok_or(WorkspaceError::InvalidPath)?;
                match tokio::fs::metadata(user_path(root, prefix)?).await {
                    Ok(meta) if meta.is_dir() => {}
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                    _ => return Err(WorkspaceError::InvalidPath),
                }
            }
        }
    }
    let mut current = candidate.as_path();
    loop {
        match tokio::fs::canonicalize(current).await {
            Ok(target) => return Ok(target),
            Err(error) if allow_missing && error.kind() == std::io::ErrorKind::NotFound => {
                // 仅文件管理器能回到尚未生成文件的最近父目录。悬空链接、无权限和不存在的
                // 目录后跟 .. 都没有可靠的目标，不能把这些路径解释为打开更上级目录的授权。
                if !matches!(
                    current.components().next_back(),
                    Some(std::path::Component::Normal(_))
                ) {
                    return Err(WorkspaceError::InvalidPath);
                }
                match tokio::fs::symlink_metadata(current).await {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                    Ok(_) => return Err(WorkspaceError::InvalidPath),
                }
                current = current.parent().ok_or(WorkspaceError::InvalidPath)?;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

pub fn user_path(root: &Path, name: &str) -> Result<PathBuf, WorkspaceError> {
    let requested = Path::new(name);
    #[cfg(windows)]
    local_path(requested)?;
    let candidate = if let Ok(relative) = requested.strip_prefix("~") {
        std::env::home_dir()
            .ok_or(WorkspaceError::InvalidPath)?
            .join(relative)
    } else {
        root.join(requested)
    };
    local_path(&candidate)?;
    Ok(candidate)
}

/// 在解析链接后检查真实落点。应用内部数据库、凭据及运行状态不作为用户文件交付。
pub async fn check_user_target(
    target: &Path,
    app_data: &Path,
    allow_directory: bool,
) -> Result<(), WorkspaceError> {
    local_path(target)?;
    // 登录自启动的配置和控制令牌存放在系统配置目录，独立于应用数据库。
    if target.ancestors().any(|dir| {
        dir.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("autostart"))
            && dir
                .parent()
                .and_then(Path::file_name)
                .is_some_and(|name| name.eq_ignore_ascii_case("codexly"))
    }) {
        return Err(WorkspaceError::InvalidPath);
    }
    let data = tokio::fs::canonicalize(app_data).await?;
    if let Ok(relative) = target.strip_prefix(&data)
        && !relative.starts_with("temporary-workspaces")
        && !relative.starts_with("temporary-workspace")
    {
        return Err(WorkspaceError::InvalidPath);
    }
    let metadata = tokio::fs::symlink_metadata(target).await?;
    if !(metadata.is_file() || allow_directory && metadata.is_dir()) {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(())
}

/// 对项目外文件只把真实父目录交给原有编辑器，复用版本锁和原子保存，保留绝对路径供后续保存。
pub struct UserFile {
    base: PathBuf,
    name: String,
    pub path: String,
}

impl UserFile {
    pub fn new(root: Option<&Path>, target: &Path) -> Result<Self, WorkspaceError> {
        let project = root.filter(|dir| target.starts_with(dir));
        let base = project
            .or_else(|| target.parent())
            .ok_or(WorkspaceError::InvalidPath)?;
        let name = super::path_guard::relative_string(base, target)?;
        let path = if project.is_some() {
            name.clone()
        } else {
            crate::local_catalog::project_path(target)
        };
        Ok(Self {
            base: base.to_owned(),
            name,
            path,
        })
    }
    pub fn read(&self) -> Result<TextFile, WorkspaceError> {
        let mut file = text_files::read_text_file(&self.base, &self.name)?;
        file.path.clone_from(&self.path);
        Ok(file)
    }
    pub fn revision(&self) -> Result<TextFileRevision, WorkspaceError> {
        text_files::read_text_file_revision(&self.base, &self.name)
    }
    pub fn save(self, mut input: SaveTextInput) -> Result<SavedTextFile, WorkspaceError> {
        input.path = self.name;
        text_files::save_text_file(&self.base, &input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reveal_missing_descendants_never_follows_dangling_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        let path = "src/missing/branch/main.rs";
        assert_eq!(
            resolve_user_path(&root, path, true).await.unwrap(),
            root.join("src")
        );
        assert!(resolve_user_path(&root, path, false).await.is_err());
        for forbidden in ["src/missing/../secret", "src/missing/.git/HEAD"] {
            assert!(matches!(
                resolve_user_path(&root, forbidden, true).await,
                Err(WorkspaceError::InvalidPath)
            ));
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("missing", root.join("link")).unwrap();
            assert!(
                resolve_user_path(&root, "link/dir/file", true)
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn parent_steps_require_existing_directories_even_when_the_target_exists() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        std::fs::write(root.join("report.md"), "ok").unwrap();
        for reveal in [false, true] {
            assert_eq!(
                resolve_user_path(&root, "src/../report.md", reveal)
                    .await
                    .unwrap(),
                root.join("report.md")
            );
            for path in [
                "missing/../report.md",
                "report.md/../report.md",
                "src/missing/../../report.md",
            ] {
                assert!(
                    resolve_user_path(&root, path, reveal).await.is_err(),
                    "{path}"
                );
            }
        }
    }

    #[tokio::test]
    async fn independent_editor_keeps_absolute_path_and_protects_internal_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let data = root.join("data");
        std::fs::create_dir(&data).unwrap();
        let report = root.join("report.md");
        std::fs::write(&report, "original").unwrap();
        let file = UserFile::new(None, &report).unwrap();
        let snapshot = file.read().unwrap();
        assert!(Path::new(&snapshot.path).is_absolute());
        assert_eq!(file.revision().unwrap().revision, snapshot.revision);
        file.save(SaveTextInput {
            path: snapshot.path,
            expected_version: snapshot.version,
            content: "updated".into(),
        })
        .unwrap();
        assert_eq!(std::fs::read_to_string(&report).unwrap(), "updated");
        assert_eq!(
            user_path(&root, "~/report.md").unwrap(),
            std::env::home_dir().unwrap().join("report.md")
        );
        assert!(check_user_target(&root, &data, false).await.is_err());
        let internal = data.join("state.sqlite3");
        std::fs::write(&internal, "internal").unwrap();
        assert!(check_user_target(&internal, &data, false).await.is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&internal, root.join("link")).unwrap();
            let target = resolve_user_path(&root, "link", false).await.unwrap();
            assert!(check_user_target(&target, &data, false).await.is_err());
        }
    }
}
