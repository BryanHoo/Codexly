use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, OnceLock, RwLock, RwLockWriteGuard, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use serde::Serialize;
use tokio::{
    sync::{Mutex as AsyncMutex, Semaphore},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use super::{
    file_search_index::{
        IndexedFile, MAX_INDEX_BYTES, ScanResult, SearchQuery, scan, search_index,
    },
    path_guard::WorkspaceError,
};

pub fn search_session(id: &str, session: &str) -> Option<String> {
    if session.is_empty()
        || session.len() > 128
        || !session
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
    {
        return None;
    }
    // 搜索与取消共用项目身份，两个窗口的同名搜索不能互相取消。
    Some(format!("{id}\0{session}"))
}

const INDEX_CACHE_TTL: Duration = Duration::from_secs(5);
const MAX_CACHED_PROJECTS: usize = 8;
const MAX_CACHE_BYTES: usize = 32 * 1024 * 1024;
const MAX_SESSIONS: usize = 32;
pub(super) const MAX_SEARCH_RESULTS: usize = 50;

#[derive(Debug, Serialize)]
pub struct FileSearchPage {
    pub data: Vec<FileSearchEntry>,
    #[serde(rename = "nextCursor", skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

impl FileSearchPage {
    fn new(mut data: Vec<FileSearchEntry>) -> Self {
        let next_cursor =
            (data.len() > MAX_SEARCH_RESULTS).then(|| data[MAX_SEARCH_RESULTS - 1].path.clone());
        data.truncate(MAX_SEARCH_RESULTS);
        Self { data, next_cursor }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchEntry {
    pub name: String,
    pub path: String,
    pub root_id: String,
    pub root_path: String,
}

struct CachedIndex {
    created_at: Instant,
    files: Arc<[IndexedFile]>,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct RootScan {
    gate: Arc<AsyncMutex<()>>,
    waiting: Mutex<Vec<Weak<WaitingQuery>>>,
}

pub(super) struct WaitingQuery {
    pub query: SearchQuery,
    pub token: Arc<CancellationToken>,
    pub result: OnceLock<(u64, Vec<IndexedFile>)>,
}

impl RootScan {
    pub fn waiters(&self) -> Vec<Arc<WaitingQuery>> {
        mutex_lock(&self.waiting)
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|query| !query.token.is_cancelled() && query.result.get().is_none())
            .collect()
    }
}

pub struct ProjectFileSearch {
    indexes: Arc<RwLock<HashMap<PathBuf, CachedIndex>>>,
    cold_sessions: Semaphore,
    sessions: Mutex<HashMap<String, Arc<CancellationToken>>>,
    roots: Mutex<HashMap<PathBuf, Weak<RootScan>>>,
    slots: Arc<Semaphore>,
    query_slots: Arc<Semaphore>,
    generation: AtomicU64,
    #[cfg(test)]
    build_count: AtomicU64,
}

impl Default for ProjectFileSearch {
    fn default() -> Self {
        // 冷扫描会读磁盘并构建索引。已缓存的查询只读共享切片，按可用核心数并行，给前台保留余量。
        let parallelism = std::thread::available_parallelism().map_or(1, usize::from);
        Self {
            indexes: Arc::default(),
            cold_sessions: Semaphore::new(MAX_SESSIONS),
            sessions: Mutex::default(),
            roots: Mutex::default(),
            slots: Arc::new(Semaphore::new(2)),
            query_slots: Arc::new(Semaphore::new(
                parallelism.saturating_sub(1).clamp(1, MAX_SESSIONS),
            )),
            generation: AtomicU64::new(0),
            #[cfg(test)]
            build_count: AtomicU64::new(0),
        }
    }
}

/// Future 取消、错误及正常结束均撤销会话；阻塞线程通过 token 协作退出。
struct SearchSession<'a> {
    search: &'a ProjectFileSearch,
    id: &'a str,
    token: Arc<CancellationToken>,
}
impl Drop for SearchSession<'_> {
    fn drop(&mut self) {
        self.token.cancel();
        self.search.finish_session(self.id, &self.token);
    }
}

impl ProjectFileSearch {
    pub async fn search(
        &self,
        root: &Path,
        root_id: &str,
        query: &str,
        session_id: &str,
    ) -> Result<FileSearchPage, WorkspaceError> {
        self.search_page(root, root_id, query, session_id, None)
            .await
    }

    pub async fn search_page(
        &self,
        root: &Path,
        root_id: &str,
        query: &str,
        session_id: &str,
        after: Option<&str>,
    ) -> Result<FileSearchPage, WorkspaceError> {
        if query.encode_utf16().take(257).count() > 256
            || after.is_some_and(|s| s.is_empty() || s.len() > 32768)
        {
            return Err(WorkspaceError::InvalidPath);
        }
        let token = self.start_session(session_id)?;
        let _session = SearchSession {
            search: self,
            id: session_id,
            token: Arc::clone(&token),
        };
        let mut cached = self.cached_index(root);
        // 只限制参与磁盘扫描和合并匹配的请求数。排队期间仍可取消，缓存命中不排在慢扫描后面。
        let _admission = if cached.is_none() {
            let permit = tokio::select! {
                biased;
                _ = token.cancelled() => return Ok(FileSearchPage::new(Vec::new())),
                permit = self.cold_sessions.acquire() => permit.map_err(|_| std::io::Error::other("file search is closed"))?,
            };
            cached = self.cached_index(root);
            Some(permit)
        } else {
            None
        };
        let query = SearchQuery::new(query, after);
        let mut root_guard = None;
        if cached.is_none() {
            let group = self.root_lock(root);
            let waiting = Arc::new(WaitingQuery {
                query: query.clone(),
                token: Arc::clone(&token),
                result: OnceLock::new(),
            });
            {
                let mut queue = mutex_lock(&group.waiting);
                // 弱引用不持有已取消的请求；连续输入期间队列也受活动会话数量约束。
                queue.retain(|query| query.strong_count() > 0);
                queue.push(Arc::downgrade(&waiting));
            }
            let guard = tokio::select! {
                guard = Arc::clone(&group.gate).lock_owned() => guard,
                _ = token.cancelled() => return Ok(FileSearchPage::new(Vec::new())),
            };
            if token.is_cancelled() {
                return Ok(FileSearchPage::new(Vec::new()));
            }
            if let Some((generation, files)) = waiting.result.get()
                && *generation == self.generation.load(Ordering::Relaxed)
            {
                // 扫描只共享相对路径，返回时使用请求自己的目录身份。
                let root_path = root.to_string_lossy();
                return Ok(FileSearchPage::new(
                    files
                        .iter()
                        .map(|file| file.entry(root_id, &root_path))
                        .collect(),
                ));
            }
            // 等待者复查其他请求刚发布的索引。只让真正的构建者持锁至发布结束。
            cached = self.cached_index(root);
            if cached.is_none() {
                root_guard = Some((guard, group));
            }
        }
        // 只在当前线程检查一页。小目录和首屏全命中无需唤醒阻塞线程，长尾匹配仍交给工作线程。
        if let Some(files) = &cached
            && (files.len() <= MAX_SEARCH_RESULTS + 1
                || (query.after.is_none()
                    && files[..=MAX_SEARCH_RESULTS]
                        .iter()
                        .all(|f| f.lower_path().contains(&query.needle))))
        {
            let data = search_index(files, &query, root_id, &root.to_string_lossy(), &token);
            return Ok(FileSearchPage::new(data));
        }
        let generation = self.generation.load(Ordering::Relaxed);
        let slots = if cached.is_some() {
            &self.query_slots
        } else {
            &self.slots
        };
        let permit = tokio::select! {
            permit = Arc::clone(slots).acquire_owned() => permit.map_err(|_| std::io::Error::other("file search is closed"))?,
            _ = token.cancelled() => return Ok(FileSearchPage::new(Vec::new())),
        };
        #[cfg(test)]
        if cached.is_none() {
            self.build_count.fetch_add(1, Ordering::Relaxed);
        }
        // 翻页说明用户仍在查找。允许大项目借用空余缓存，减少后续每页重复扫盘。
        let budget = if cached.is_none() && after.is_some() {
            self.available_index_bytes()
        } else {
            MAX_INDEX_BYTES
        };
        let worker_root = root.to_owned();
        let root_id = root_id.to_owned();
        let worker_token = Arc::clone(&token);
        let (result, _root_guard) = tokio::task::spawn_blocking(move || {
            // 资源租约跟随真实 worker，外层取消不能提前放行新的阻塞扫描。
            let _permit = permit;
            let result = match cached {
                Some(files) => Ok(ScanResult {
                    data: search_index(
                        &files,
                        &query,
                        &root_id,
                        &worker_root.to_string_lossy(),
                        &worker_token,
                    ),
                    index: None,
                }),
                None => scan(
                    &worker_root,
                    &query,
                    &root_id,
                    &worker_token,
                    budget,
                    root_guard
                        .as_ref()
                        .map(|(_, group)| (group.as_ref(), generation)),
                ),
            };
            (result, root_guard)
        })
        .await
        .map_err(|_| std::io::Error::other("project file search task failed"))?;
        let result = result?;
        if token.is_cancelled() {
            return Ok(FileSearchPage::new(Vec::new()));
        }
        if let Some((files, bytes)) = result.index {
            let mut indexes = write_lock(&self.indexes);
            // invalidate 与发布使用同一锁，旧扫描不得重新装入失效缓存。
            if self.generation.load(Ordering::Relaxed) == generation {
                store_index(&mut indexes, root.to_owned(), files, bytes);
                self.expire_index(root.to_owned());
            }
        }
        Ok(FileSearchPage::new(result.data))
    }

    pub fn cancel(&self, session_id: &str) {
        if let Some(token) = mutex_lock(&self.sessions).get(session_id) {
            token.cancel();
        }
    }

    pub fn invalidate(&self, root: &Path) {
        let mut indexes = write_lock(&self.indexes);
        self.generation.fetch_add(1, Ordering::Relaxed);
        indexes.remove(root);
    }

    fn root_lock(&self, root: &Path) -> Arc<RootScan> {
        let mut roots = mutex_lock(&self.roots);
        roots.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = roots.get(root).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(RootScan::default());
        roots.insert(root.to_owned(), Arc::downgrade(&lock));
        lock
    }

    fn start_session(&self, id: &str) -> Result<Arc<CancellationToken>, WorkspaceError> {
        if id.len() > 1024 {
            return Err(WorkspaceError::InvalidPath);
        }
        let mut sessions = mutex_lock(&self.sessions);
        let token = Arc::new(CancellationToken::new());
        if let Some(previous) = sessions.insert(id.to_owned(), Arc::clone(&token)) {
            previous.cancel();
        }
        Ok(token)
    }

    fn finish_session(&self, id: &str, token: &Arc<CancellationToken>) {
        let mut sessions = mutex_lock(&self.sessions);
        if sessions
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, token))
        {
            sessions.remove(id);
        }
    }

    fn available_index_bytes(&self) -> usize {
        let used = read_lock(&self.indexes)
            .values()
            .filter(|index| index.created_at.elapsed() < INDEX_CACHE_TTL)
            .map(|index| index.bytes)
            .sum();
        MAX_CACHE_BYTES.saturating_sub(used).max(MAX_INDEX_BYTES)
    }

    fn expire_index(&self, root: PathBuf) {
        // 仅在发布后安排一次回收。空闲时无需轮询，旧定时器也不能移除刚重建的索引。
        let indexes = Arc::downgrade(&self.indexes);
        let deadline = Instant::now() + INDEX_CACHE_TTL;
        tokio::spawn(async move {
            tokio::time::sleep_until(deadline).await;
            let Some(indexes) = indexes.upgrade() else {
                return;
            };
            let expired = {
                let mut indexes = write_lock(&indexes);
                if !indexes
                    .get(&root)
                    .is_some_and(|entry| entry.created_at.elapsed() >= INDEX_CACHE_TTL)
                {
                    return;
                }
                indexes.remove(&root)
            };
            // 大索引析构可能释放数十万条路径，离开锁和异步调度线程后再释放。
            if let Some(entry) = expired
                && entry.files.len() > MAX_SEARCH_RESULTS
            {
                tokio::task::spawn_blocking(move || drop(entry));
            }
        });
    }

    fn cached_index(&self, root: &Path) -> Option<Arc<[IndexedFile]>> {
        read_lock(&self.indexes)
            .get(root)
            .filter(|cached| cached.created_at.elapsed() < INDEX_CACHE_TTL)
            .map(|cached| Arc::clone(&cached.files))
    }

    #[cfg(test)]
    pub(super) fn retained_index_bytes(&self) -> usize {
        read_lock(&self.indexes)
            .values()
            .map(|cached| cached.bytes)
            .sum()
    }

    #[cfg(test)]
    fn store_index(&self, root: PathBuf, files: Arc<[IndexedFile]>) {
        let bytes = files.iter().map(IndexedFile::retained_bytes).sum();
        store_index(&mut write_lock(&self.indexes), root, files, bytes);
    }
}

fn store_index(
    indexes: &mut HashMap<PathBuf, CachedIndex>,
    root: PathBuf,
    files: Arc<[IndexedFile]>,
    bytes: usize,
) {
    indexes.remove(&root);
    if bytes > MAX_CACHE_BYTES {
        return;
    }
    indexes.retain(|_, cached| cached.created_at.elapsed() < INDEX_CACHE_TTL);
    let mut retained = indexes.values().map(|cached| cached.bytes).sum::<usize>();
    while indexes.len() >= MAX_CACHED_PROJECTS || retained.saturating_add(bytes) > MAX_CACHE_BYTES {
        let Some(oldest) = indexes
            .iter()
            .min_by_key(|(_, cached)| cached.created_at)
            .map(|(root, _)| root.clone())
        else {
            break;
        };
        if let Some(removed) = indexes.remove(&oldest) {
            retained -= removed.bytes;
        }
    }
    indexes.insert(
        root,
        CachedIndex {
            created_at: Instant::now(),
            files,
            bytes,
        },
    );
}

fn mutex_lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}
fn read_lock<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|error| error.into_inner())
}
fn write_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
#[path = "file_search_tests.rs"]
mod tests;
