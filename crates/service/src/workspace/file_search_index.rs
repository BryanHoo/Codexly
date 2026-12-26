use std::{cmp::Ordering, path::Path, sync::Arc};

use ignore::WalkBuilder;
use tokio_util::sync::CancellationToken;

use super::{
    file_search::{FileSearchEntry, MAX_SEARCH_RESULTS, RootScan},
    path_guard::{WorkspaceError, relative_string},
};

pub(super) const MAX_INDEX_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug)]
pub(super) struct IndexedFile {
    path: Box<str>,
    lower_path: Option<Box<str>>,
}

impl IndexedFile {
    pub fn new(path: String) -> Self {
        // 常见的小写路径只保留一份，文件名仅在返回的前 50 项中分配。
        let lower = path.to_lowercase();
        Self {
            lower_path: (lower != path).then(|| lower.into_boxed_str()),
            path: path.into_boxed_str(),
        }
    }

    pub fn lower_path(&self) -> &str {
        self.lower_path.as_deref().unwrap_or(&self.path)
    }

    pub fn retained_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.path.len()
            + self.lower_path.as_deref().map_or(0, str::len)
    }
    fn compare(&self, other: &Self) -> Ordering {
        self.lower_path()
            .cmp(other.lower_path())
            .then_with(|| self.path.cmp(&other.path))
    }
    fn collect_match(&self, query: &str, matches: &mut Vec<IndexedFile>) {
        if self.lower_path().contains(query) {
            let position = matches
                .binary_search_by(|current| current.compare(self))
                .unwrap_or_else(|index| index);
            if position < MAX_SEARCH_RESULTS {
                matches.insert(position, self.clone());
                if matches.len() > MAX_SEARCH_RESULTS {
                    matches.pop();
                }
            }
        }
    }

    pub fn entry(&self, root_id: &str, root_path: &str) -> FileSearchEntry {
        FileSearchEntry {
            name: self.path.rsplit('/').next().unwrap_or_default().to_owned(),
            path: self.path.to_string(),
            root_id: root_id.to_owned(),
            root_path: root_path.to_owned(),
        }
    }
}

pub(super) struct ScanResult {
    pub index: Option<Arc<[IndexedFile]>>,
    pub data: Vec<FileSearchEntry>,
}

/// 超预算后释放索引，继续扫描全部目录，仅保留排序最靠前的 50 个匹配项。
/// 不能简单截断文件表，否则目录末尾的文件会永久无法搜索。
pub(super) fn scan(
    root: &Path,
    query: &str,
    root_id: &str,
    token: &CancellationToken,
    budget: usize,
    batch: Option<(&RootScan, u64)>,
) -> Result<ScanResult, WorkspaceError> {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .parents(true)
        .ignore(true)
        .git_global(true)
        .git_ignore(true)
        .git_exclude(true)
        .require_git(false)
        .filter_entry(|entry| {
            !matches!(
                entry.file_name().to_str(),
                Some(
                    ".git"
                        | ".next"
                        | ".turbo"
                        | "build"
                        | "coverage"
                        | "dist"
                        | "node_modules"
                        | ".DS_Store"
                )
            )
        })
        .follow_links(false);
    let mut files = Vec::new();
    let mut waiting = Vec::new();
    let mut matches: Vec<IndexedFile> = Vec::with_capacity(MAX_SEARCH_RESULTS);
    let mut bytes = 0_usize;
    let mut cacheable = true;
    for entry in builder.build() {
        if token.is_cancelled() {
            return Ok(ScanResult {
                index: None,
                data: Vec::new(),
            });
        }
        let entry = entry.map_err(|error| std::io::Error::other(error.to_string()))?;
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let file = IndexedFile::new(relative_string(root, entry.path())?);
        file.collect_match(query, &mut matches);
        if cacheable {
            bytes = bytes.saturating_add(file.retained_bytes());
            if bytes <= budget {
                files.push(file);
                continue;
            }
            // 索引即将被释放，此时仍持有完整前缀。把已在同一目录排队的查询一起纳入，
            // 补算前缀后共同处理余下路径，每个请求仅保留前 50 项。晚到的请求不能使用残缺结果。
            if let Some((group, _)) = batch {
                for waiter in group.waiters() {
                    let mut results = Vec::new();
                    for previous in &files {
                        if token.is_cancelled() || waiter.token.is_cancelled() {
                            break;
                        }
                        previous.collect_match(&waiter.query, &mut results);
                    }
                    waiting.push((waiter, results));
                }
            }
            files = Vec::new();
            cacheable = false;
        }
        for (waiter, results) in &mut waiting {
            if !waiter.token.is_cancelled() {
                file.collect_match(&waiter.query, results);
            }
        }
    }
    if token.is_cancelled() {
        return Ok(ScanResult {
            index: None,
            data: Vec::new(),
        });
    }
    // 仅完整遍历成功才发布；失败或取消后，等待者可继续竞争构建权。
    if let Some((_, generation)) = batch {
        for (waiter, results) in waiting {
            let _ = waiter.result.set((generation, results));
        }
    }
    let index = cacheable.then(|| {
        files.sort_unstable_by(IndexedFile::compare);
        Arc::from(files)
    });
    let root_path = root.to_string_lossy();
    Ok(ScanResult {
        index,
        data: matches
            .iter()
            .map(|file| file.entry(root_id, &root_path))
            .collect(),
    })
}

pub(super) fn search_index(
    files: &[IndexedFile],
    query: &str,
    root_id: &str,
    root_path: &str,
    token: &CancellationToken,
) -> Vec<FileSearchEntry> {
    files
        .iter()
        .take_while(|_| !token.is_cancelled())
        .filter(|file| file.lower_path().contains(query))
        .take(MAX_SEARCH_RESULTS)
        .map(|file| file.entry(root_id, root_path))
        .collect()
}
