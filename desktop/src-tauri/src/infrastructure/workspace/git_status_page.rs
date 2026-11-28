//! UI 每次仅接收一页元数据；后续页复用有界短期快照，写操作仍重新严格校验。
use super::{
    git_models::{GitChange, GitStatus},
    git_read::read_page_status,
    path_guard::WorkspaceError,
};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

const PAGE_SIZE: usize = 1_000;
const CACHE_PATH_BYTES: usize = 32 * 1024 * 1024;
const CACHE_TTL: Duration = Duration::from_secs(60);
const CACHE_REPOSITORIES: usize = 4;
static CACHE: LazyLock<GitStatusPageCache> = LazyLock::new(GitStatusPageCache::default);

#[derive(Default)]
pub(super) struct GitStatusPageCache(Mutex<VecDeque<CachedStatus>>);

struct CachedChange {
    path: Arc<str>,
    kind: &'static str,
    stats: crate::domain::file_change::FileChangeStats,
}
struct CachedStatus {
    root: PathBuf,
    repository: Option<String>,
    created: Instant,
    bytes: usize,
    header: GitStatus,
    staged: Vec<CachedChange>,
    unstaged: Vec<CachedChange>,
}

pub async fn get_git_status_page(
    root: &Path,
    repository: Option<&str>,
    cursor: Option<&str>,
) -> Result<GitStatus, WorkspaceError> {
    get_git_status_page_with_cache(&CACHE, root, repository, cursor).await
}

pub(super) async fn get_git_status_page_with_cache(
    cache: &'static GitStatusPageCache,
    root: &Path,
    repository: Option<&str>,
    cursor: Option<&str>,
) -> Result<GitStatus, WorkspaceError> {
    let cursor = cursor
        .and_then(|value| value.split_once(':'))
        .and_then(|(snapshot, offset)| {
            offset
                .parse::<usize>()
                .ok()
                .map(|offset| (snapshot, offset))
        });
    if let Some((snapshot, offset)) = cursor
        && let Some(page) = cached_page(cache, root, repository, snapshot, offset)?
    {
        return Ok(page);
    }

    // 首页仍读取当前状态与内容指纹，只有快照一致才复用旧统计。
    let current = read_page_status(root, repository).await?;
    let mut status = current.status;
    let offset = cursor
        .filter(|(snapshot, _)| *snapshot == status.snapshot)
        .map_or(0, |(_, offset)| offset);
    if let Some(mut page) = cached_page(cache, root, repository, &status.snapshot, offset)? {
        // 分支候选可能独立于当前变更而更新，保留本次读取获得的引用。
        page.base_branches = status.base_branches;
        page.branches = status.branches;
        return Ok(page);
    }

    if let Some(repo) = current.repo {
        status.stats = Some(
            super::git_stats::read_stats(
                &repo,
                &mut status.staged,
                &mut status.unstaged,
                current.tracked_unstaged,
            )
            .await?,
        );
    }
    let result = page(&status, offset);
    if let Some(cached) = CachedStatus::new(root, repository, status) {
        {
            let mut cache = cache.0.lock().map_err(|_| WorkspaceError::InvalidPath)?;
            cache.retain(|entry| {
                entry.created.elapsed() < CACHE_TTL
                    && (entry.root != root || entry.repository.as_deref() != repository)
            });
            let mut bytes = cached.bytes + cache.iter().map(|entry| entry.bytes).sum::<usize>();
            // 多个 worktree 共享原有总预算，优先淘汰最近最少访问的快照。
            while cache.len() >= CACHE_REPOSITORIES || bytes > CACHE_PATH_BYTES {
                if let Some(oldest) = cache.pop_front() {
                    bytes -= oldest.bytes;
                }
            }
            cache.push_back(cached);
        }
        // 即使没有新请求，到期快照也会退出缓存。
        tokio::spawn(async move {
            tokio::time::sleep(CACHE_TTL).await;
            if let Ok(mut cache) = cache.0.lock() {
                cache.retain(|entry| entry.created.elapsed() < CACHE_TTL);
            }
        });
    }
    Ok(result)
}

fn cached_page(
    cache: &GitStatusPageCache,
    root: &Path,
    repository: Option<&str>,
    snapshot: &str,
    offset: usize,
) -> Result<Option<GitStatus>, WorkspaceError> {
    let mut cache = cache.0.lock().map_err(|_| WorkspaceError::InvalidPath)?;
    let Some(position) = cache.iter().position(|entry| {
        entry.root == root
            && entry.repository.as_deref() == repository
            && entry.header.snapshot == snapshot
            && entry.created.elapsed() < CACHE_TTL
    }) else {
        return Ok(None);
    };
    let entry = cache
        .remove(position)
        .expect("cache position checked under lock");
    let page = entry.page(offset);
    cache.push_back(entry);
    Ok(Some(page))
}

impl CachedStatus {
    fn new(root: &Path, repository: Option<&str>, mut status: GitStatus) -> Option<Self> {
        let total = status.staged.len() + status.unstaged.len();
        let mut bytes = total.checked_mul(std::mem::size_of::<CachedChange>())?;
        if bytes > CACHE_PATH_BYTES {
            return None;
        }
        let mut paths: HashMap<&str, Arc<str>> = HashMap::new();
        let staged = compact(&status.staged, &mut paths, &mut bytes)?;
        let unstaged = compact(&status.unstaged, &mut paths, &mut bytes)?;
        drop(paths);
        status.staged = Vec::new();
        status.unstaged = Vec::new();
        Some(Self {
            root: root.to_owned(),
            repository: repository.map(str::to_owned),
            created: Instant::now(),
            bytes,
            header: status,
            staged,
            unstaged,
        })
    }

    fn page(&self, offset: usize) -> GitStatus {
        let mut result = self.header.clone();
        let staged_count = self.staged.len();
        let total = staged_count + self.unstaged.len();
        let end = offset.saturating_add(PAGE_SIZE).min(total);
        let expand = |change: &CachedChange| GitChange {
            path: change.path.to_string(),
            kind: change.kind,
            diff: String::new(),
            stats: change.stats,
            original_path: None,
            truncated: false,
        };
        result.staged = self
            .staged
            .iter()
            .skip(offset)
            .take(PAGE_SIZE)
            .map(expand)
            .collect();
        result.unstaged = self
            .unstaged
            .iter()
            .skip(offset.saturating_sub(staged_count))
            .take(end.saturating_sub(offset.max(staged_count)))
            .map(expand)
            .collect();
        result.next_cursor = (end < total).then(|| format!("{}:{end}", result.snapshot));
        result.total_changes = Some(total);
        result
    }
}

fn page(status: &GitStatus, offset: usize) -> GitStatus {
    let staged_count = status.staged.len();
    let total = staged_count + status.unstaged.len();
    let end = offset.saturating_add(PAGE_SIZE).min(total);
    GitStatus {
        stats: status.stats,
        base_branches: status.base_branches.clone(),
        branch: status.branch.clone(),
        branches: status.branches.clone(),
        repository_mode: status.repository_mode,
        snapshot: status.snapshot.clone(),
        staged: status
            .staged
            .iter()
            .skip(offset)
            .take(PAGE_SIZE)
            .cloned()
            .collect(),
        unstaged: status
            .unstaged
            .iter()
            .skip(offset.saturating_sub(staged_count))
            .take(end.saturating_sub(offset.max(staged_count)))
            .cloned()
            .collect(),
        next_cursor: (end < total).then(|| format!("{}:{end}", status.snapshot)),
        total_changes: Some(total),
    }
}

fn compact<'a>(
    changes: &'a [GitChange],
    paths: &mut HashMap<&'a str, Arc<str>>,
    bytes: &mut usize,
) -> Option<Vec<CachedChange>> {
    let mut result = Vec::with_capacity(changes.len());
    for change in changes {
        // 同一路径的 staged/unstaged 共用字符串，省去补丁占位与写入专用旧路径。
        let path = paths.entry(change.path.as_str()).or_insert_with(|| {
            *bytes += change.path.len() + 3 * std::mem::size_of::<usize>();
            Arc::from(change.path.as_str())
        });
        if *bytes > CACHE_PATH_BYTES {
            return None;
        }
        result.push(CachedChange {
            path: Arc::clone(path),
            kind: change.kind,
            stats: change.stats,
        });
    }
    Some(result)
}
