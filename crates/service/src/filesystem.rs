use std::fs::{self, DirEntry, FileType};
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::sidebar::{
    FilesystemRoot, HostFileEntry, HostFileListing, ProjectDirectoryEntry, ProjectDirectoryListing,
};

/// 根目录允许用户自行配置。其下各级由后端命名，读写和回收都不能沿链接进入其他项目。
/// 调用方传入已校验的单段目录名，尚未创建的目录交由写入方按需创建。
pub(crate) fn owned_directory(root: &Path, segments: &[&str]) -> io::Result<PathBuf> {
    let mut path = root.to_owned();
    for segment in segments {
        path.push(segment);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if !metadata.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // 目录联接也属于重解析点，不能只排除符号链接。
            if metadata.file_attributes() & 0x400 != 0 {
                return Err(io::ErrorKind::InvalidInput.into());
            }
        }
    }
    Ok(path)
}

pub async fn list_project_directories(
    default_path: &Path,
    requested_path: Option<&str>,
    include_hidden: bool,
) -> Result<ProjectDirectoryListing, std::io::Error> {
    let requested = requested_path.map_or_else(|| default_path.to_path_buf(), PathBuf::from);
    let (path, mut entries, roots) =
        read_picker_entries(requested, include_hidden, |entry, name, kind| {
            kind.is_dir().then(|| ProjectDirectoryEntry {
                modified_at_ms: modified_at_ms(entry),
                name,
                // 父目录已经规范化，直接拼接 DirEntry 路径可避免 Windows junction 再次解析失败。
                path: entry.path().to_string_lossy().into_owned(),
            })
        })
        .await?;
    entries.sort_unstable_by(|left, right| {
        left.name
            .to_lowercase()
            .cmp(&right.name.to_lowercase())
            .then_with(|| left.name.cmp(&right.name))
    });

    Ok(ProjectDirectoryListing {
        entries,
        parent_path: path
            .parent()
            .map(|parent| parent.to_string_lossy().into_owned()),
        path: path.to_string_lossy().into_owned(),
        roots,
    })
}

pub async fn list_host_files(
    default_path: &Path,
    requested_path: Option<&str>,
    kind: &str,
    include_hidden: bool,
) -> Result<HostFileListing, std::io::Error> {
    if !matches!(kind, "file" | "image" | "directory") {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid host file kind",
        ));
    }
    let requested = requested_path.map_or_else(|| default_path.to_path_buf(), PathBuf::from);
    let images_only = kind == "image";
    let directories_only = kind == "directory";
    let (path, mut entries, roots) =
        read_picker_entries(requested, include_hidden, move |entry, name, file_type| {
            let path = entry.path();
            let is_directory = file_type.is_dir();
            if (!is_directory && !file_type.is_file())
                || (!is_directory && (directories_only || images_only != is_image_path(&path)))
            {
                return None;
            }
            Some(HostFileEntry {
                modified_at_ms: modified_at_ms(entry),
                name,
                path: path.to_string_lossy().into_owned(),
                kind: if is_directory { "directory" } else { "file" },
            })
        })
        .await?;
    entries.sort_unstable_by(|left, right| {
        left.kind
            .cmp(right.kind)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(HostFileListing {
        entries,
        parent_path: path
            .parent()
            .map(|parent| parent.to_string_lossy().into_owned()),
        path: path.to_string_lossy().into_owned(),
        roots,
    })
}

async fn read_picker_entries<T: Send + 'static>(
    requested: PathBuf,
    include_hidden: bool,
    map_entry: impl Fn(&DirEntry, String, FileType) -> Option<T> + Send + 'static,
) -> io::Result<(PathBuf, Vec<T>, Vec<FilesystemRoot>)> {
    // 一次调度完成枚举和属性读取，避免大目录逐条切换到阻塞线程。
    tokio::task::spawn_blocking(move || {
        let path = fs::canonicalize(requested)?;
        if !fs::metadata(&path)?.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "path is not a directory",
            ));
        }
        let mut entries = Vec::new();
        for entry in fs::read_dir(&path)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if !include_hidden && name.starts_with('.') {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                // Windows 磁盘根目录可能包含无法读取属性的系统项。
                continue;
            };
            entries.extend(map_entry(&entry, name, file_type));
        }
        // Windows 盘符可能指向离线网络盘，探测也要留在阻塞线程。
        Ok((path, entries, filesystem_roots()))
    })
    .await
    .map_err(io::Error::other)?
}

fn modified_at_ms(entry: &DirEntry) -> Option<i64> {
    // DirEntry 元数据不跟随符号链接。单项时间不可用时保留条目。
    let metadata = entry.metadata().ok()?;
    if metadata.is_symlink() {
        return None;
    }
    match metadata.modified().ok()?.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok(),
        Err(error) => i64::try_from(error.duration().as_millis())
            .ok()
            .map(|ms| -ms),
    }
}

fn is_image_path(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "webp"
            )
        })
}

#[cfg(not(target_os = "windows"))]
fn filesystem_roots() -> Vec<FilesystemRoot> {
    vec![FilesystemRoot {
        name: "/".to_owned(),
        path: "/".to_owned(),
    }]
}

#[cfg(target_os = "windows")]
fn filesystem_roots() -> Vec<FilesystemRoot> {
    (b'A'..=b'Z')
        .filter_map(|drive| {
            let path = format!("{}:\\", char::from(drive));
            Path::new(&path).is_dir().then(|| FilesystemRoot {
                name: path.clone(),
                path,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::{fs, time::SystemTime};

    use super::{list_host_files, list_project_directories};

    #[tokio::test]
    async fn directory_listing_should_filter_hidden_and_non_directories() {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("codeagent-sidebar-{unique}"));
        fs::create_dir_all(root.join("zeta")).unwrap();
        fs::create_dir_all(root.join("alpha")).unwrap();
        fs::create_dir_all(root.join(".hidden")).unwrap();
        fs::write(root.join("file.txt"), b"ignored").unwrap();
        let canonical_root = fs::canonicalize(&root).unwrap();

        let listing = list_project_directories(&root, None, false)
            .await
            .expect("directory should list");

        assert_eq!(
            listing
                .entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            ["alpha", "zeta"]
        );
        assert_eq!(listing.path, canonical_root.to_string_lossy());
        assert_eq!(
            listing.parent_path.as_deref(),
            canonical_root
                .parent()
                .map(|path| path.to_string_lossy())
                .as_deref()
        );
        assert!(!listing.roots.is_empty());

        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn picker_listings_serialize_modification_times() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("project")).unwrap();
        fs::write(root.path().join("notes.txt"), b"").unwrap();
        fs::write(root.path().join("screen.png"), b"").unwrap();

        let project = list_project_directories(root.path(), None, false)
            .await
            .unwrap();
        let files = list_host_files(root.path(), None, "file", false)
            .await
            .unwrap();
        let images = list_host_files(root.path(), None, "image", false)
            .await
            .unwrap();
        for (listing, names) in [
            (serde_json::to_value(project).unwrap(), &["project"][..]),
            (
                serde_json::to_value(files).unwrap(),
                &["project", "notes.txt"][..],
            ),
            (
                serde_json::to_value(images).unwrap(),
                &["project", "screen.png"][..],
            ),
        ] {
            let entries = listing["entries"].as_array().unwrap();
            assert_eq!(entries.len(), names.len());
            for (entry, name) in entries.iter().zip(names) {
                let expected = fs::metadata(root.path().join(name))
                    .unwrap()
                    .modified()
                    .unwrap()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap()
                    .as_millis();
                assert_eq!(entry["name"].as_str(), Some(*name));
                assert_eq!(entry["modifiedAtMs"].as_u64(), Some(expected as u64));
            }
        }
    }
}
