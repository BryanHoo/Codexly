use super::*;
use std::collections::HashMap;

// 每次提交独占临时日志。只在首个大块到来时建文件，替换字段、撤销或提交后随所有者释放。
#[derive(Default)]
struct Archive {
    file: Option<File>,
    buffer: Vec<u8>,
    failed: bool,
}

#[derive(Default)]
pub(in crate::task::history) struct Archives {
    entries: HashMap<String, HashMap<&'static str, Archive>>,
    buffered: usize,
}

impl Archives {
    pub(super) fn append(&mut self, id: &str, key: &'static str, text: &str) {
        let archive = self
            .entries
            .entry(id.to_owned())
            .or_default()
            .entry(key)
            .or_default();
        if !archive.failed {
            self.buffered += text.len();
            archive.buffer.extend_from_slice(text.as_bytes());
        }
    }

    pub(super) fn remove(&mut self, id: &str, key: &str) {
        if let Some(fields) = self.entries.get_mut(id)
            && let Some(old) = fields.remove(key)
        {
            self.buffered -= old.buffer.len();
            if fields.is_empty() {
                self.entries.remove(id);
            }
        }
    }

    pub(super) fn contains(&self, id: &str, key: &str) -> bool {
        self.entries
            .get(id)
            .is_some_and(|fields| fields.contains_key(key))
    }

    pub(in crate::task::history) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(in crate::task::history) fn needs_flush(&self) -> bool {
        self.buffered >= 128 * 1024
    }

    pub(in crate::task::history) fn flush(&mut self, dir: &Path) {
        for archive in self
            .entries
            .values_mut()
            .flat_map(|fields| fields.values_mut())
        {
            if archive.buffer.is_empty() {
                continue;
            }
            let bytes = std::mem::take(&mut archive.buffer);
            if archive.file.is_none() {
                archive.file = tempfile::tempfile_in(dir).ok();
            }
            archive.failed = archive
                .file
                .as_mut()
                .is_none_or(|f| f.write_all(&bytes).is_err());
        }
        self.buffered = 0;
    }

    // 提交可能重试，每次从头读取。同一日志按普通文件的单份容量分卷，不把完整原文读回事件线程。
    pub(super) fn save(
        &self,
        id: &str,
        key: &str,
        name: &str,
        pending: &mut attachments::Pending,
        files: &mut Vec<Value>,
    ) -> Option<()> {
        let archive = self.entries.get(id)?.get(key)?;
        if archive.failed {
            return None;
        }
        let mut file = archive.file.as_ref();
        let size = if let Some(f) = &mut file {
            f.rewind().ok()?;
            f.metadata().ok()?.len()
        } else {
            0
        };
        let mut reader: Box<dyn Read + '_> = match file {
            Some(f) => Box::new(f.chain(archive.buffer.as_slice())),
            None => Box::new(archive.buffer.as_slice()),
        };
        let mut remaining = size + archive.buffer.len() as u64;
        let limit = workspace::max_content_bytes("file").ok()? as u64;
        let mut part = 1;
        while remaining > 0 {
            let bytes = remaining.min(limit);
            if files.len() >= 128 {
                return None;
            }
            files.push(pending.file(
                (&mut reader).take(bytes),
                bytes as usize,
                &format!("{name}-{part}.txt"),
                "text/plain",
                None,
            )?);
            remaining -= bytes;
            part += 1;
        }
        Some(())
    }
}
