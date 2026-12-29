use super::*;
use crate::agents::Catalog;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tempfile::NamedTempFile;
use tokio::sync::mpsc;

const LIMIT: u64 = 256 * 1024 * 1024;
const GRACE: u64 = 60_000;
const POLICY: &str = "cache-policy.json";

#[derive(PartialEq)]
struct Policy {
    replayable: bool,
    accessed: u64,
    protect: u64,
}

fn now() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

pub(super) fn directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

fn policy(dir: &Path) -> Option<Policy> {
    if !directory(dir) {
        return None;
    }
    let path = dir.join(POLICY);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 1024 {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(1025)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 1024 {
        return None;
    }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let accessed = value["accessedAt"].as_u64()?;
    let protect = value["protectUntil"]
        .as_u64()
        .filter(|v| *v <= accessed.saturating_add(GRACE))
        .unwrap_or(0);
    Some(Policy {
        replayable: value["replayable"].as_bool()?,
        accessed,
        protect,
    })
}

fn save(dir: &Path, replayable: bool, protect: u64) -> Option<()> {
    let mut file = NamedTempFile::new_in(dir).ok()?;
    serde_json::to_writer(
        &mut file,
        &json!({"replayable":replayable,"accessedAt":now()?,"protectUntil":protect}),
    )
    .ok()?;
    file.persist(dir.join(POLICY)).ok()?;
    Some(())
}

// 原生回放只保留拼接后的文本，无法重建用户上传时的文件名和分块边界。
// 与回放附件共用同一仓储，提交历史前必须先禁止整库淘汰。
pub(super) fn preserve_inputs(dir: &Path) -> Option<()> {
    match fs::symlink_metadata(dir.join(POLICY)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => save(dir, false, 0),
        Ok(_) => match policy(dir) {
            Some(p) if p.replayable => save(dir, false, p.protect),
            _ => Some(()),
        },
        Err(_) => None,
    }
}

// 仅成功完成原生冷回放时建立可重放证据。已有的禁止回收策略和未知格式不能被读取操作提升。
pub(super) fn rebuilt(dir: &Path) {
    if fs::symlink_metadata(dir.join(POLICY)).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
        && save(dir, true, 0).is_none()
    {
        eprintln!("ACP_HISTORY_POLICY_FAILED");
    }
}

// 命中后给页面跳转留出时间，未命中的批量扫描不延长保护期。
pub(super) fn protect_hit(dir: &Path) {
    if let Some(p) = policy(dir)
        && now()
            .and_then(|t| save(dir, p.replayable, t + GRACE))
            .is_none()
    {
        eprintln!("ACP_HISTORY_POLICY_FAILED");
    }
}

pub(crate) async fn update_policy(dir: PathBuf, allow_replay: bool) {
    let result = tokio::task::spawn_blocking(move || {
        if directory(dir.parent()?)
            && let Some(p) = policy(&dir)
        {
            save(&dir, allow_replay && p.replayable, p.protect)?;
        }
        Some(())
    })
    .await;
    if !matches!(result, Ok(Some(()))) {
        eprintln!("ACP_HISTORY_POLICY_FAILED");
    }
}

fn generation_file(path: &Path) -> bool {
    path.file_stem()
        .and_then(|v| v.to_str())
        .is_some_and(generation)
        && matches!(
            path.extension().and_then(|v| v.to_str()),
            Some("jsonl" | "tmp")
        )
}

// 仅统计历史代际和内容仓储的逻辑字节，不读取大文件，不跟随链接或遍历用户上传目录。
fn bytes(dir: &Path, depth: u8) -> io::Result<u64> {
    let mut total = 0u64;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_file() && (depth > 0 || generation_file(&entry.path())) {
            total = total.saturating_add(entry.metadata()?.len());
        } else if kind.is_dir()
            && depth < 4
            && (depth > 0 || entry.file_name() == "content-attachments")
        {
            total = total.saturating_add(bytes(&entry.path(), depth + 1)?);
        }
    }
    Ok(total)
}

struct Candidate {
    dir: PathBuf,
    policy: Policy,
    bytes: u64,
}

fn scan(root: &Path) -> io::Result<(u64, Vec<Candidate>)> {
    let mut total = 0u64;
    let mut entries = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_name().to_str().is_some_and(hex) {
            continue;
        }
        let dir = entry.path();
        let Some(policy) = policy(&dir).filter(|p| p.replayable) else {
            continue;
        };
        if let Ok(bytes) = bytes(&dir, 0)
            && bytes > 0
        {
            total = total.saturating_add(bytes);
            entries.push(Candidate { dir, policy, bytes });
        }
    }
    entries.sort_unstable_by_key(|e| e.policy.accessed);
    Ok((total, entries))
}

fn evict(candidate: Candidate) -> Option<u64> {
    let dir = &candidate.dir;
    // 两把租约到手后再检查访问时间、保护期及历史头，扫描结果不能直接授权删除。
    if !directory(dir.parent()?)
        || policy(dir)? != candidate.policy
        || candidate.policy.protect > now()?
    {
        return None;
    }
    let head = read_head(dir)?;
    if head.get("forkPrefix").is_some()
        || head["forkPending"] == true
        || head["turnPending"] == true
        || head["incomplete"] == true
    {
        return None;
    }
    // 扫描后若文件大小发生变化，留给下一轮重新评估容量。
    if bytes(dir, 0).ok()? != candidate.bytes {
        return None;
    }
    let marker = dir.join("cache-evicted");
    if head.is_null() {
        if !fs::symlink_metadata(&marker).ok()?.is_file() {
            return None;
        }
    } else {
        let (id, end) = pointer(&head)?;
        let meta = fs::symlink_metadata(dir.join(format!("{id}.jsonl"))).ok()?;
        if !meta.is_file() || meta.len() != end {
            return None;
        }
        // 中断后仍能识别为需要重放的任务，禁止仅 resume 后返回空历史。
        NamedTempFile::new_in(dir).ok()?.persist(&marker).ok()?;
        fs::remove_file(dir.join("current")).ok()?;
    }
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        if entry.file_type().ok()?.is_file() && generation_file(&entry.path()) {
            fs::remove_file(entry.path()).ok()?;
        }
    }
    let content = dir.join("content-attachments");
    if directory(&content) {
        fs::remove_dir_all(content).ok()?;
    }
    Some(candidate.bytes)
}

async fn prune(host: &Host, root: PathBuf) -> Option<u64> {
    let (mut total, entries) = tokio::task::spawn_blocking(move || scan(&root))
        .await
        .ok()?
        .ok()?;
    let mut retry = None;
    for candidate in entries {
        if total <= LIMIT {
            break;
        }
        let remaining = candidate.policy.protect.saturating_sub(now()?);
        if remaining > 0 {
            if remaining <= GRACE {
                retry = Some(remaining.min(retry.unwrap_or(GRACE)));
            }
            continue;
        }
        let path = project_path(&candidate.dir);
        let cache = format!("history-cache:{path}");
        let writer = format!("history:{path}");
        let Some(owner) = Catalog::claim(host, &cache).await.ok()? else {
            continue;
        };
        if let Ok(Some(token)) = Catalog::claim(host, &writer).await {
            if let Ok(Some(removed)) = tokio::task::spawn_blocking(move || evict(candidate)).await {
                total = total.saturating_sub(removed);
            }
            let _ = Catalog::release(host, &writer, &token).await;
        }
        Catalog::release(host, &cache, &owner).await.ok()?;
    }
    retry
}

// 容量为一的通知合并短时间内的退订。扫描期间的新通知留至下一轮，断连时随主循环停止。
pub(crate) async fn maintain(host: &Host, mut releases: mpsc::Receiver<()>) {
    let mut retry = None;
    let mut exports = None;
    loop {
        // 启动时处理历史积压。长驻宿主只借用已有退订通知，每天至多再扫一次，无需空闲轮询。
        if exports
            .is_none_or(|last: std::time::Instant| last.elapsed() >= attachments::cleanup::AGE)
            && let Some(root) = host.agents.history_dir()
        {
            exports = Some(std::time::Instant::now());
            let _ = tokio::task::spawn_blocking(move || attachments::cleanup::prune(&root)).await;
        }
        if let Some(delay) = retry.take() {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(delay)) => (),
                _ = releases.recv() => tokio::time::sleep(Duration::from_millis(delay.min(1000))).await,
            }
        } else {
            if releases.recv().await.is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        while releases.try_recv().is_ok() {}
        let Some(dir) = host.agents.history_dir() else {
            continue;
        };
        if !tokio::fs::symlink_metadata(&dir)
            .await
            .is_ok_and(|m| m.is_dir())
        {
            continue;
        }
        let Ok(root) = tokio::fs::canonicalize(dir).await else {
            continue;
        };
        let key = format!(
            "history-cache:{}",
            project_path(&root.join("cache-maintenance"))
        );
        let Ok(Some(owner)) = Catalog::claim(host, &key).await else {
            continue;
        };
        retry = prune(host, root).await;
        if Catalog::release(host, &key, &owner).await.is_err() {
            eprintln!("ACP_HISTORY_PRUNE_FAILED");
        }
    }
}
