use std::{fs, time::SystemTime};

use super::*;

#[tokio::test]
async fn file_search_should_respect_project_ignore_rules() {
    let root = test_root("ignore");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::create_dir_all(root.join("ignored")).unwrap();
    fs::create_dir_all(root.join(".hidden")).unwrap();
    fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
    fs::write(root.join("src/visible-match.rs"), "").unwrap();
    fs::write(root.join("ignored/ignored-match.rs"), "").unwrap();
    fs::write(root.join(".hidden/hidden-match.rs"), "").unwrap();
    let root = fs::canonicalize(root).unwrap();
    let search = ProjectFileSearch::default();

    let page = search
        .search(&root, "root-a", "match", "session-a")
        .await
        .unwrap();

    assert_eq!(page.data.len(), 1);
    assert_eq!(page.data[0].path, "src/visible-match.rs");
    assert_eq!(page.data[0].root_id, "root-a");
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn file_search_should_reuse_and_invalidate_the_project_index() {
    let root = test_root("cache");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/first.rs"), "").unwrap();
    let root = fs::canonicalize(root).unwrap();
    let search = ProjectFileSearch::default();
    search
        .search(&root, "root-a", "first", "session-a")
        .await
        .unwrap();
    fs::write(root.join("src/second.rs"), "").unwrap();

    let cached = search
        .search(&root, "root-a", "second", "session-b")
        .await
        .unwrap();
    search.invalidate(&root);
    let refreshed = search
        .search(&root, "root-a", "second", "session-c")
        .await
        .unwrap();

    assert!(cached.data.is_empty());
    assert_eq!(refreshed.data[0].path, "src/second.rs");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn starting_a_new_query_should_cancel_the_previous_session_token() {
    let search = ProjectFileSearch::default();
    let previous = search.start_session("session-a").unwrap();

    let current = search.start_session("session-a").unwrap();

    assert!(previous.is_cancelled());
    assert!(!current.is_cancelled());
}

#[test]
fn stopping_a_query_should_set_its_cancellation_token() {
    let search = ProjectFileSearch::default();
    let cancellation = search.start_session("session-a").unwrap();

    search.cancel("session-a");

    assert!(cancellation.is_cancelled());
}

#[test]
fn project_index_cache_should_remain_bounded() {
    let search = ProjectFileSearch::default();

    for index in 0..=MAX_CACHED_PROJECTS {
        search.store_index(PathBuf::from(format!("/project-{index}")), Arc::from([]));
    }

    assert_eq!(read_lock(&search.indexes).len(), MAX_CACHED_PROJECTS);
}

#[tokio::test]
async fn dropped_search_should_cancel_worker_and_release_session() {
    let root = test_root("dropped");
    fs::create_dir_all(&root).unwrap();
    let search = ProjectFileSearch::default();
    let mut pending = Box::pin(search.search(&root, "root", "", "cancelled"));
    tokio::select! { biased; _ = &mut pending => panic!("worker must yield"), _ = std::future::ready(()) => {} }
    drop(pending);
    assert!(mutex_lock(&search.sessions).is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn pagination_can_borrow_unused_cache_without_exceeding_total_budget() {
    let search = ProjectFileSearch::default();
    let root = PathBuf::from("/large");
    let large = IndexedFile::new("x".repeat(MAX_INDEX_BYTES));
    assert!(large.retained_bytes() <= search.available_index_bytes());
    search.store_index(root.clone(), Arc::from([large]));
    assert!(search.cached_index(&root).is_some());
    assert_eq!(search.available_index_bytes(), MAX_INDEX_BYTES);
}

#[test]
fn oversized_index_should_not_remain_cached() {
    let search = ProjectFileSearch::default();
    let file = IndexedFile::new("x".repeat(MAX_CACHE_BYTES));
    search.store_index(PathBuf::from("/oversized"), Arc::from([file]));
    assert!(search.cached_index(Path::new("/oversized")).is_none());
}

fn test_root(label: &str) -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!("codeagent-search-{label}-{unique}"))
}

#[test]
fn cache_should_enforce_total_retained_bytes() {
    let search = ProjectFileSearch::default();
    for index in 0..4 {
        let file = IndexedFile::new("x".repeat(10 * 1024 * 1024));
        search.store_index(PathBuf::from(format!("/bytes-{index}")), Arc::from([file]));
    }
    assert!(
        read_lock(&search.indexes)
            .values()
            .map(|entry| entry.bytes)
            .sum::<usize>()
            <= MAX_CACHE_BYTES
    );
    assert!(search.cached_index(Path::new("/bytes-0")).is_none());
}

#[test]
fn oversized_scan_should_find_late_matches_with_bounded_results() {
    let root = test_root("fallback");
    fs::create_dir_all(&root).unwrap();
    for index in 0..100 {
        fs::write(root.join(format!("match-{index:03}.txt")), "").unwrap();
    }
    fs::write(root.join("zzz-target.txt"), "").unwrap();
    let token = CancellationToken::new();
    let group = RootScan::default();
    let waiter = Arc::new(WaitingQuery {
        query: SearchQuery::new("match", None),
        token: Arc::new(CancellationToken::new()),
        result: OnceLock::new(),
    });
    mutex_lock(&group.waiting).push(Arc::downgrade(&waiter));
    let result = scan(
        &root,
        &SearchQuery::new("target", None),
        "root",
        &token,
        1024,
        Some((&group, 1)),
    )
    .unwrap();
    assert!(result.index.is_none());
    assert_eq!(result.data[0].path, "zzz-target.txt");
    let result = scan(
        &root,
        &SearchQuery::new("match", None),
        "root",
        &token,
        1,
        None,
    )
    .unwrap();
    assert_eq!(result.data.len(), MAX_SEARCH_RESULTS + 1);
    let next = scan(
        &root,
        &SearchQuery::new("match", Some(&result.data[49].path)),
        "root",
        &token,
        1,
        None,
    )
    .unwrap();
    assert_eq!(next.data.len(), 50);
    assert_eq!(next.data[0].path, "match-050.txt");
    assert_eq!(result.data[0].path, "match-000.txt");
    assert_eq!(result.data[49].path, "match-049.txt");
    // 共用扫描必须覆盖溢出前后的全部路径，排序与独立全量查询一致。
    let (generation, matches) = waiter.result.get().unwrap();
    assert_eq!(*generation, 1);
    let shared = search_index(
        matches,
        &SearchQuery::new("match", None),
        "other",
        &root.to_string_lossy(),
        &token,
    );
    assert!(
        shared
            .iter()
            .map(|file| &file.path)
            .eq(result.data.iter().map(|file| &file.path))
    );
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test(start_paused = true)]
async fn idle_search_releases_expired_index_and_keeps_newer_scan() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("match.txt"), "").unwrap();
    let search = ProjectFileSearch::default();
    search.search(root.path(), "r", "", "first").await.unwrap();
    tokio::time::advance(INDEX_CACHE_TTL / 2).await;
    search.invalidate(root.path());
    search.search(root.path(), "r", "", "second").await.unwrap();
    tokio::time::advance(INDEX_CACHE_TTL / 2).await;
    tokio::task::yield_now().await;
    assert!(search.cached_index(root.path()).is_some());
    tokio::time::advance(INDEX_CACHE_TTL).await;
    tokio::task::yield_now().await;
    assert_eq!(search.retained_index_bytes(), 0);
}

#[tokio::test]
async fn saturated_search_waits_and_cancels_without_blocking_an_index_hit() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("match.txt"), "").unwrap();
    let search = ProjectFileSearch::default();
    search.search(root.path(), "r", "", "warm").await.unwrap();
    let cold = tempfile::tempdir().unwrap();
    fs::write(cold.path().join("found.rs"), "").unwrap();
    let permits = search.slots.acquire_many(2).await.unwrap();
    let ids: Vec<_> = (0..MAX_SESSIONS).map(|i| i.to_string()).collect();
    let mut held = Vec::new();
    for id in &ids {
        let mut pending = Box::pin(search.search(cold.path(), "r", "", id));
        tokio::select! {biased; _ = &mut pending => panic!("cold search must wait"), _ = std::future::ready(()) => {}}
        held.push(pending);
    }
    let mut queued = Box::pin(search.search(cold.path(), "r", "", "queued"));
    tokio::select! {biased; _ = &mut queued => panic!("capacity must not reject the next search"), _ = std::future::ready(()) => {}}
    let hot = search
        .search(root.path(), "r", "match", "hot")
        .await
        .unwrap();
    assert_eq!(hot.data.len(), 1);
    search.cancel("queued");
    assert!(queued.await.unwrap().data.is_empty());
    let mut resumed = Box::pin(search.search(cold.path(), "r", "", "next"));
    tokio::select! {biased; _ = &mut resumed => panic!("cold search must wait"), _ = std::future::ready(()) => {}}
    drop(held);
    drop(permits);
    assert_eq!(resumed.await.unwrap().data[0].path, "found.rs");
    assert!(mutex_lock(&search.sessions).is_empty());
}

#[tokio::test]
async fn cancelled_waiter_should_not_consume_worker_capacity() {
    let search = ProjectFileSearch::default();
    let permits = Arc::clone(&search.slots)
        .acquire_many_owned(2)
        .await
        .unwrap();
    let mut pending = Box::pin(search.search(Path::new("/unused"), "root", "", "waiting"));
    tokio::select! { biased; _ = &mut pending => panic!("worker must wait"), _ = std::future::ready(()) => {} }
    search.cancel("waiting");
    let result = tokio::time::timeout(Duration::from_secs(1), pending)
        .await
        .unwrap()
        .unwrap();
    assert!(result.data.is_empty());
    assert!(mutex_lock(&search.sessions).is_empty());
    drop(permits);
    assert_eq!(search.slots.available_permits(), 2);
}

#[tokio::test]
async fn search_can_find_files_beyond_twenty_directories() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let dir = root.join("src/".repeat(21));
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("Deep.rs"), "").unwrap();
    let page = ProjectFileSearch::default()
        .search(&root, "root", "deep", "query")
        .await
        .unwrap();
    assert_eq!(page.data[0].name, "Deep.rs");
}

#[tokio::test]
async fn cached_query_does_not_wait_for_a_directory_scan() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    fs::write(root.join("ready.txt"), "").unwrap();
    for i in 0..MAX_SEARCH_RESULTS {
        fs::write(root.join(format!("early-{i}.txt")), "").unwrap();
    }
    let search = ProjectFileSearch::default();
    search
        .search(&root, "root", "ready", "first")
        .await
        .unwrap();
    let group = search.root_lock(&root);
    let _scan = Arc::clone(&group.gate).lock_owned().await;
    let _slots = search.slots.acquire_many(2).await.unwrap();
    let page = tokio::time::timeout(
        Duration::from_secs(1),
        search.search(&root, "root", "ready", "second"),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(page.data[0].name, "ready.txt");
    let _queries = search
        .query_slots
        .acquire_many(search.query_slots.available_permits() as u32)
        .await
        .unwrap();
    let page = tokio::time::timeout(
        Duration::from_secs(1),
        search.search(&root, "root", "early", "third"),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(page.data.len(), MAX_SEARCH_RESULTS);
}

#[tokio::test]
async fn concurrent_queries_should_reuse_one_directory_index() {
    let root = test_root("concurrent");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("file.txt"), "").unwrap();
    let search = ProjectFileSearch::default();
    let (first, second) = tokio::join!(
        search.search(&root, "root", "file", "first"),
        search.search(&root, "root", "file", "second")
    );
    assert_eq!(first.unwrap().data.len(), 1);
    assert_eq!(second.unwrap().data.len(), 1);
    assert_eq!(search.build_count.load(Ordering::Relaxed), 1);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
#[ignore = "manual performance baseline"]
async fn performance_baseline_long_path_search() {
    // 第二组大小写混合路径需要保留独立搜索键，压缩后仍超出单目录预算。
    for prefix in ["d".repeat(168), "Mixed".repeat(40)] {
        long_path_search(&prefix).await;
    }
}

async fn long_path_search(prefix: &str) {
    let dir = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap();
    for i in 0..100 {
        let module = root.join(format!("{prefix}-{i:03}"));
        fs::create_dir(&module).unwrap();
        for j in 0..400 {
            fs::write(module.join(format!("file-{j:04}.ts")), "").unwrap();
        }
    }
    let search = Arc::new(ProjectFileSearch::default());
    let mut workers = Vec::new();
    let started = std::time::Instant::now();
    for i in 0..8 {
        let search = Arc::clone(&search);
        let root = root.clone();
        workers.push(tokio::spawn(async move {
            let query = format!("file-{i:04}");
            let page = search.search(&root, &query, &query, &query).await.unwrap();
            assert!(page.data.iter().all(|file| file.root_id == query));
            assert_eq!(page.data.len(), MAX_SEARCH_RESULTS);
            assert!(
                page.data
                    .iter()
                    .all(|file| file.name == format!("{query}.ts"))
            );
        }));
    }
    for worker in workers {
        worker.await.unwrap();
    }
    let builds = search.build_count.load(Ordering::Relaxed);
    println!(
        "Long path: {builds} scans, {} bytes in {:?}",
        search.retained_index_bytes(),
        started.elapsed()
    );
    assert_eq!(builds, 1);
}

#[tokio::test]
async fn exact_path_precedes_substrings_and_cached_pages_resume_without_duplicates() {
    let root = tempfile::tempdir().unwrap();
    for i in 0..60 {
        fs::write(root.path().join(format!("a-{i:03}-log")), "").unwrap();
    }
    fs::write(root.path().join("log"), "").unwrap();
    let search = ProjectFileSearch::default();
    let first = search
        .search(root.path(), "root", "log", "one")
        .await
        .unwrap();
    assert_eq!(first.data[0].path, "log");
    let next = search
        .search_page(
            root.path(),
            "root",
            "log",
            "two",
            first.next_cursor.as_deref(),
        )
        .await
        .unwrap();
    assert_eq!(next.data[0].path, "a-049-log");
    assert_eq!(next.data.len(), 11);
    assert!(next.next_cursor.is_none());
}

#[tokio::test]
async fn project_search_rejects_overlong_queries_before_scanning() {
    let dir = tempfile::tempdir().unwrap();
    let search = ProjectFileSearch::default();
    assert!(
        search
            .search_page(dir.path(), "root", &"😀".repeat(128), "ok", None)
            .await
            .is_ok()
    );
    assert!(matches!(
        search
            .search_page(dir.path(), "root", &"😀".repeat(129), "large", None)
            .await,
        Err(WorkspaceError::InvalidPath)
    ));
}

#[test]
fn cancelling_file_search_is_scoped_to_the_project() {
    let search = ProjectFileSearch::default();
    let a = search_session("a", "search-1").unwrap();
    let b = search_session("b", "search-1").unwrap();
    let first = search.start_session(&a).unwrap();
    let second = search.start_session(&b).unwrap();
    assert!(!first.is_cancelled());
    search.cancel(&a);
    assert!(first.is_cancelled());
    assert!(!second.is_cancelled());
    assert!(search_session("b", r"a\b").is_none());
    assert!(search_session("b", &"s".repeat(129)).is_none());
}
