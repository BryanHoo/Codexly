use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{self, BufWriter, Read, Seek, SeekFrom, Write},
    path::PathBuf,
};

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid conversation history")
}

struct Archive {
    spool: File,
    task: Value,
    pages: Vec<Vec<String>>,
    turns: HashMap<String, Vec<(u64, usize)>>,
}

impl Archive {
    fn new() -> io::Result<Self> {
        Ok(Self {
            spool: tempfile::tempfile()?,
            task: Value::Null,
            pages: Vec::new(),
            turns: HashMap::new(),
        })
    }

    fn push(&mut self, mut snapshot: Value) -> io::Result<()> {
        if self.task.is_null() {
            self.task = json!({});
            for field in ["id", "projectId", "title", "engine", "status", "updatedAt"] {
                self.task[field] = snapshot.get_mut(field).ok_or_else(invalid)?.take();
            }
        }
        // 宿主从最近一页往前读。先把正文放入匿名临时文件，跨页仅保留回合 ID 和磁盘位置。
        let mut added = Vec::new();
        let mut offset = self.spool.stream_position()?;
        let mut writer = BufWriter::new(&mut self.spool);
        for turn in snapshot["turns"].as_array_mut().ok_or_else(invalid)? {
            let object = turn.as_object_mut().ok_or_else(invalid)?;
            object.remove("processCursor");
            // 合并时按条目和字段补齐时间；拒绝损坏的映射，不能在写入途中因 JSON 类型不匹配而崩溃。
            if let Some(times) = object.get("itemTimings").filter(|v| !v.is_null())
                && !times
                    .as_object()
                    .is_some_and(|map| map.values().all(Value::is_object))
            {
                return Err(invalid());
            }
            let id = turn["id"].as_str().ok_or_else(invalid)?;
            let entries = self.turns.entry(id.to_owned()).or_default();
            if entries.is_empty() {
                added.push(id.to_owned());
            }
            let bytes = serde_json::to_vec(turn)?;
            writer.write_all(&bytes)?;
            entries.push((offset, bytes.len()));
            offset += bytes.len() as u64;
        }
        writer.flush()?;
        self.pages.push(added);
        Ok(())
    }

    fn write_turn(&mut self, id: &str, writer: &mut impl Write) -> io::Result<()> {
        let mut latest = Value::Null;
        let mut seen = HashSet::new();
        let mut groups = Vec::new();
        // 同一回合的条目可以跨页，重复项以较新的快照为准，时间字段逐项补齐。
        for (offset, len) in self.turns.remove(id).ok_or_else(invalid)? {
            self.spool.seek(SeekFrom::Start(offset))?;
            let mut data = vec![0; len];
            self.spool.read_exact(&mut data)?;
            let mut turn: Value = serde_json::from_slice(&data)?;
            let mut items = Vec::new();
            for item in turn["items"].as_array_mut().ok_or_else(invalid)? {
                let key = item["id"].as_str().ok_or_else(invalid)?;
                if seen.insert(key.to_owned()) {
                    items.push(item.take());
                }
            }
            groups.push(items);
            if latest.is_null() {
                latest = turn;
            } else if let Some(times) = turn["itemTimings"].as_object() {
                for (key, timing) in times {
                    for (field, value) in timing.as_object().ok_or_else(invalid)? {
                        if latest["itemTimings"][key].get(field).is_none() {
                            latest["itemTimings"][key][field] = value.clone();
                        }
                    }
                }
            }
        }
        latest["items"] = Value::Array(groups.into_iter().rev().flatten().collect());
        serde_json::to_writer(writer, &latest)?;
        Ok(())
    }

    fn finish(mut self, path: Option<PathBuf>) -> io::Result<File> {
        // 桌面只在用户选定的目录创建临时文件，落盘后原子替换。Web 返回自动回收的文件句柄。
        let (file, temp) = if let Some(path) = &path {
            let (file, temp) =
                tempfile::NamedTempFile::new_in(path.parent().ok_or_else(invalid)?)?.into_parts();
            (file, Some(temp))
        } else {
            (tempfile::tempfile()?, None)
        };
        let mut writer = BufWriter::new(file);
        write!(
            writer,
            "{{\"format\":\"codexly-conversation\",\"version\":1,\"exportedAt\":\"{}\",\"task\":{},\"turns\":[",
            jiff::Timestamp::now(),
            self.task
        )?;
        let mut first = true;
        while let Some(page) = self.pages.pop() {
            for id in page {
                if !first {
                    writer.write_all(b",")?;
                }
                first = false;
                self.write_turn(&id, &mut writer)?;
            }
        }
        writer.write_all(b"]}\n")?;
        let mut file = writer.into_inner().map_err(|e| e.into_error())?;
        if let (Some(temp), Some(path)) = (temp, path) {
            file.sync_all()?;
            temp.persist(path).map_err(|e| e.error)?;
        } else {
            file.rewind()?;
        }
        Ok(file)
    }
}

pub async fn export<F: Future<Output = io::Result<Value>> + Send>(
    project: &str,
    task: &str,
    path: Option<PathBuf>,
    mut read: impl FnMut(Option<String>) -> F + Send,
) -> io::Result<File> {
    let mut archive = tokio::task::spawn_blocking(Archive::new).await??;
    let mut cursors = HashSet::new();
    let mut cursor = None;
    loop {
        let snapshot = read(cursor).await?;
        if snapshot["projectId"] != project || snapshot["id"] != task {
            return Err(invalid());
        }
        cursor = match snapshot.get("turnsNextCursor") {
            Some(Value::Null) => None,
            Some(Value::String(next)) if !next.is_empty() && cursors.insert(next.clone()) => {
                Some(next.clone())
            }
            _ => return Err(invalid()),
        };
        archive = tokio::task::spawn_blocking(move || {
            archive.push(snapshot)?;
            Ok::<_, io::Error>(archive)
        })
        .await??;
        if cursor.is_none() {
            break;
        }
    }
    tokio::task::spawn_blocking(move || archive.finish(path)).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(turns: Value, next: Value) -> Value {
        json!({"projectId":"p","id":"t","engine":"codex","title":"对话","status":"idle","updatedAt":"now","settings":"secret","turns":turns,"turnsNextCursor":next})
    }

    #[tokio::test]
    async fn pages_merge_in_order_with_latest_items_and_no_private_fields() {
        let mut file = export("p", "t", None, async |cursor| {
            Ok(if cursor.is_none() {
                page(json!([{
                    "id":"new","processCursor":"private",
                    "items":[{"id":"b","text":"中文🐈"}],"itemTimings":{"b":{"end":2}}
                }]), json!("older"))
            } else {
                page(json!([
                    {"id":"old","items":[]},
                    {"id":"new","items":[{"id":"a"},{"id":"b","text":"stale"}],"itemTimings":{"b":{"start":1}}}
                ]), Value::Null)
            })
        })
        .await
        .unwrap();
        let record: Value = serde_json::from_reader(&mut file).unwrap();
        assert_eq!(
            record["turns"],
            json!([{"id":"old","items":[]},{"id":"new","items":[{"id":"a"},{"id":"b","text":"中文🐈"}],"itemTimings":{"b":{"start":1,"end":2}}}])
        );
        assert!(record["task"].get("settings").is_none());
        assert_eq!(record["version"], 1);
    }

    #[tokio::test]
    async fn export_can_stream_more_than_sixty_four_mib() {
        let file = export("p", "t", None, async |cursor| {
            let n = cursor.as_deref().unwrap_or("0").parse::<usize>().unwrap();
            let next = if n == 64 {
                Value::Null
            } else {
                json!((n + 1).to_string())
            };
            Ok(page(
                json!([{"id":n.to_string(),"items":[{"id":"i","text":"x".repeat(1024*1024)}]}]),
                next,
            ))
        })
        .await
        .unwrap();
        assert!(file.metadata().unwrap().len() > 64 * 1024 * 1024);
    }

    #[tokio::test]
    async fn failed_export_preserves_destination_and_cleans_temporary_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("record.json");
        std::fs::write(&path, "original").unwrap();
        for bad in [
            page(json!([]), json!("loop")),
            page(json!([{"id":"bad","items":[{}]}]), Value::Null),
            page(
                json!([{"id":"bad","items":[],"itemTimings":{"i":42}}]),
                Value::Null,
            ),
            json!({"projectId":"other","id":"t"}),
        ] {
            assert!(
                export("p", "t", Some(path.clone()), async |_| Ok(bad.clone()))
                    .await
                    .is_err()
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
            assert_eq!(dir.path().read_dir().unwrap().count(), 1);
        }
        export("p", "t", Some(path.clone()), async |_| {
            Ok(page(json!([]), Value::Null))
        })
        .await
        .unwrap();
        let record: Value = serde_json::from_reader(File::open(path).unwrap()).unwrap();
        assert_eq!(record["turns"], json!([]));
    }
}
