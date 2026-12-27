use super::*;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::SystemTime,
};

const BLOCK: usize = 128 * 1024;
const INDEX_COUNT: usize = 16;

struct Index {
    blob: String,
    size: usize,
    modified: Option<SystemTime>,
    prefix: Vec<u8>,
    blocks: Vec<[u8; 32]>,
}

// 仅保留已通过整文件摘要校验的块摘要。512 MiB 文件的索引占 128 KiB，不保留打开的文件或正文。
static INDEXES: Mutex<VecDeque<Arc<Index>>> = Mutex::new(VecDeque::new());

pub(super) fn range(
    mut file: File,
    blob: &str,
    size: usize,
    (start, end): (u64, u64),
    cancel: &CancellationToken,
    valid_header: impl FnOnce(&[u8]) -> bool,
) -> Option<Value> {
    let modified = file.metadata().ok()?.modified().ok();
    let cached = INDEXES
        .lock()
        .ok()?
        .iter()
        .find(|index| index.blob == blob && index.size == size && index.modified == modified)
        .cloned();
    let mut buffer = vec![0u8; BLOCK.min(size)];
    let index = match cached {
        Some(index) => index,
        None => {
            let mut index = Index {
                blob: blob.to_owned(),
                size,
                modified,
                prefix: Vec::new(),
                blocks: Vec::with_capacity(size.div_ceil(BLOCK)),
            };
            let mut digest = Sha256::new();
            for offset in (0..size).step_by(BLOCK) {
                if cancel.is_cancelled() {
                    return None;
                }
                let chunk = &mut buffer[..BLOCK.min(size - offset)];
                file.read_exact(chunk).ok()?;
                if offset == 0 {
                    index.prefix.extend_from_slice(&chunk[..12.min(size)]);
                }
                digest.update(&*chunk);
                index.blocks.push(Sha256::digest(&*chunk).into());
            }
            if encode_lower_hex(digest.finalize()) != blob || cancel.is_cancelled() {
                return None;
            }
            let index = Arc::new(index);
            let mut indexes = INDEXES.lock().ok()?;
            indexes.retain(|old| old.blob != blob);
            if indexes.len() >= INDEX_COUNT {
                indexes.pop_front();
            }
            indexes.push_back(index.clone());
            index
        }
    };
    // 即使外部修改恢复了时间戳，也只交付本次读出且与已校验内容逐块匹配的字节。
    if !valid_header(&index.prefix) {
        return None;
    }
    let first = start as usize / BLOCK;
    let blocks = index.blocks.get(first..=end as usize / BLOCK)?;
    file.seek(SeekFrom::Start((first * BLOCK) as u64)).ok()?;
    let mut bytes = Vec::with_capacity((end - start + 1) as usize);
    for (block, expected) in blocks.iter().enumerate() {
        if cancel.is_cancelled() {
            return None;
        }
        let offset = (first + block) * BLOCK;
        let chunk = &mut buffer[..BLOCK.min(size - offset)];
        file.read_exact(chunk).ok()?;
        if Sha256::digest(&*chunk)[..] != *expected {
            return None;
        }
        bytes.extend_from_slice(
            &chunk[(start as usize).saturating_sub(offset)
                ..(end as usize + 1 - offset).min(chunk.len())],
        );
    }
    if file.metadata().ok()?.len() != size as u64 {
        return None;
    }
    Some(
        json!({"start":start,"prefix":URL_SAFE_NO_PAD.encode(&index.prefix),"data":URL_SAFE_NO_PAD.encode(bytes)}),
    )
}

// 导出目录可被外部程序修改。原图仍逐次验证，只有缩略图本身也匹配已知摘要才跳过解码。
static THUMBNAILS: Mutex<VecDeque<(String, String)>> = Mutex::new(VecDeque::new());

pub(super) fn thumbnail(
    mut file: File,
    path: &Path,
    blob: &str,
    cancel: &CancellationToken,
) -> Option<usize> {
    let expected = THUMBNAILS
        .lock()
        .ok()?
        .iter()
        .find(|(key, _)| key == blob)
        .map(|(_, digest)| digest.clone());
    if let Some(expected) = expected
        && let Some(data) = read(path, 1024 * 1024)
        && hash(&data) == expected
    {
        return Some(data.len());
    }
    file.rewind().ok()?;
    let bytes = input::images::thumbnail(file, cancel)?;
    if cancel.is_cancelled() {
        return None;
    }
    let mut temp = NamedTempFile::new_in(path.parent()?).ok()?;
    temp.write_all(&bytes).ok()?;
    temp.persist(path).ok()?;
    let digest = hash(&bytes);
    let mut thumbnails = THUMBNAILS.lock().ok()?;
    thumbnails.retain(|(key, _)| key != blob);
    if thumbnails.len() >= 512 {
        thumbnails.pop_front();
    }
    thumbnails.push_back((blob.to_owned(), digest));
    Some(bytes.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_cross_blocks_and_recheck_bytes_even_if_timestamp_is_restored() {
        let dir = tempfile::tempdir().unwrap();
        let mut stage = Pending::new(dir.path(), "task".into());
        let mut data = vec![b'a'; BLOCK * 9 + 3];
        data[BLOCK - 1..BLOCK + 3].copy_from_slice("🙂".as_bytes());
        let item = stage
            .save("source.rs", "file", "application/octet-stream", &data)
            .unwrap();
        stage.publish(false).unwrap().commit();
        fs::write(dir.path().join("current"), "{}").unwrap();
        let base = dir.path().join(CONTENT);
        let key = hash(b"task");
        let id = item["id"].as_str().unwrap();
        let page = |header: &str, cancel: &CancellationToken| {
            let request = Export {
                max: SAFE,
                range: Some(header.into()),
                cancel: cancel.clone(),
                ..Default::default()
            };
            let result = export_cached(dir.path(), &key, id, &request)?;
            workspace::AttachmentRange::decode(&result["range"], header, data.len() as u64)
        };
        let cancel = CancellationToken::new();
        let header = format!("bytes={}-{}", BLOCK - 1, BLOCK + 2);
        assert_eq!(page(&header, &cancel).unwrap().bytes, "🙂".as_bytes());
        assert_eq!(page("bytes=-3", &cancel).unwrap().bytes, b"aaa");
        assert!(!base.join("exports").exists());
        cancel.cancel();
        assert!(page(&header, &cancel).is_none());

        let path = base.join("blobs").join(&key).join(hash(&data));
        let mut file = fs::OpenOptions::new().write(true).open(path).unwrap();
        let modified = file.metadata().unwrap().modified().unwrap();
        file.seek(SeekFrom::Start(BLOCK as u64)).unwrap();
        file.write_all(b"x").unwrap();
        file.set_modified(modified).unwrap();
        drop(file);
        assert!(page(&header, &CancellationToken::new()).is_none());
    }
}
