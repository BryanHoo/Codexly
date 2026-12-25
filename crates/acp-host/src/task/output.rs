use super::*;
use std::{cell::RefCell, collections::VecDeque, time::Duration};
use tokio::sync::watch;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Outputs(RefCell<VecDeque<Stream>>);

struct Stream {
    id: String,
    project: String,
    task: String,
    text: String,
    units: usize,
    changed: watch::Sender<()>,
    done: CancellationToken,
}

impl Stream {
    fn append(&mut self, delta: &str) {
        const LIMIT: usize = 128 * 1024;
        if self.done.is_cancelled() || self.text.len() > LIMIT || delta.is_empty() {
            return;
        }
        // 存储预算按 UTF-8 字节，客户端游标按 UTF-16 码元。截断标记只追加一次。
        let end = delta.floor_char_boundary((LIMIT - self.text.len()).min(delta.len()));
        let start = self.text.len();
        self.text.push_str(&delta[..end]);
        if end < delta.len() {
            self.text.push_str("\n[命令输出已达到保留上限]");
        }
        self.units += self.text[start..].encode_utf16().count();
        if self.changed.receiver_count() > 0 {
            self.changed.send_replace(());
        }
    }

    fn page(&self, cursor: usize) -> Option<Value> {
        // 从尾部定位增量，避免每次续读都扫描完整日志；拒绝切开代理对的游标。
        let mut rest = self.units.checked_sub(cursor)?;
        let mut start = self.text.len();
        for ch in self.text.chars().rev() {
            if rest == 0 {
                break;
            }
            rest = rest.checked_sub(ch.len_utf16())?;
            start -= ch.len_utf8();
        }
        Some(
            json!({"cursor":self.units,"text":&self.text[start..],"done":self.done.is_cancelled()}),
        )
    }
}

impl Outputs {
    pub(super) fn open(&self, project: &str, task: &str) -> Option<String> {
        let mut streams = self.0.borrow_mut();
        if streams.len() >= 128 {
            let index = streams.iter().position(|s| s.done.is_cancelled())?;
            streams.remove(index);
        }
        let id = Uuid::new_v4().to_string();
        streams.push_back(Stream {
            id: id.clone(),
            project: project.into(),
            task: task.into(),
            text: String::new(),
            units: 0,
            changed: watch::channel(()).0,
            done: CancellationToken::new(),
        });
        Some(id)
    }

    pub(super) fn append(&self, id: &str, text: &str) {
        if let Some(stream) = self.0.borrow_mut().iter_mut().rev().find(|s| s.id == id) {
            stream.append(text);
        }
    }

    pub(super) fn finish(&self, id: &str, fallback: Option<&str>) -> Option<Value> {
        let mut streams = self.0.borrow_mut();
        let stream = streams
            .iter_mut()
            .find(|s| s.id == id && !s.done.is_cancelled())?;
        // 完成帧可能重复携带所有日志。只在从未收到增量时补用完整结果。
        if stream.text.is_empty() {
            stream.append(fallback.unwrap_or_default());
        }
        stream.done.cancel();
        (!stream.text.is_empty()).then(|| Value::String(stream.text.clone()))
    }

    pub(super) fn remove_task(&self, project: &str, task: &str) {
        self.0
            .borrow_mut()
            .retain(|s| s.project != project || s.task != task);
    }

    pub(super) fn release(&self, project: &str) {
        self.0.borrow_mut().retain(|s| s.project != project);
    }

    pub(super) async fn read(
        &self,
        project: &str,
        task: &str,
        p: &Value,
        cancel: CancellationToken,
    ) -> Option<Value> {
        if cancel.is_cancelled() {
            return None;
        }
        let id = p["outputId"].as_str().filter(|s| !s.is_empty())?;
        let cursor = p["cursor"]
            .as_u64()
            .filter(|n| *n <= 9_007_199_254_740_991)?;
        let matches = |s: &&Stream| s.id == id && s.project == project && s.task == task;
        let (mut changes, done) = {
            let streams = self.0.borrow();
            let Some(stream) = streams.iter().find(matches) else {
                return Some(Value::Null);
            };
            if cursor > stream.units as u64 {
                return Some(Value::Null);
            }
            if cursor != stream.units as u64 || stream.done.is_cancelled() {
                return Some(stream.page(cursor as usize).unwrap_or(Value::Null));
            }
            if streams
                .iter()
                .map(|s| s.changed.receiver_count())
                .sum::<usize>()
                >= 16
            {
                return None;
            }
            (stream.changed.subscribe(), stream.done.clone())
        };
        // 仅尾部读者长轮询。首个增量到来后合并 32ms，完成和取消立即唤醒。
        tokio::select! {
            biased;
            _=cancel.cancelled()=>return None,
            _=done.cancelled()=>{},
            _=tokio::time::sleep(Duration::from_secs(1))=>{},
            change=changes.changed()=>{
                if change.is_ok(){
                    tokio::select!{
                        _=cancel.cancelled()=>return None,
                        _=done.cancelled()=>{},
                        _=tokio::time::sleep(Duration::from_millis(32))=>{},
                    }
                }
            }
        }
        // 释放或淘汰后不得再从旧引用返回正文。
        Some(
            self.0
                .borrow()
                .iter()
                .find(matches)
                .and_then(|s| s.page(cursor as usize))
                .unwrap_or(Value::Null),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn scoped_readers_wake_on_append_and_lose_access_on_release() {
        let hub = Outputs::default();
        let id = hub.open("p", "t").unwrap();
        let p = json!({"outputId":id,"cursor":0});
        let read = || hub.read("p", "t", &p, CancellationToken::new());
        assert_eq!(
            hub.read("other", "t", &p, CancellationToken::new()).await,
            Some(Value::Null)
        );
        let (result, ()) =
            tokio::join!(biased; read(),async{hub.append(&id,"🌱");hub.append(&id,"a");});
        assert_eq!(result, Some(json!({"cursor":3,"text":"🌱a","done":false})));
        let tail = json!({"outputId":id,"cursor":3});
        let (result, ()) = tokio::join!(biased;hub.read("p","t",&tail,CancellationToken::new()),async{hub.release("p")});
        assert_eq!(result, Some(Value::Null));
        assert_eq!(read().await, Some(Value::Null));
    }

    #[test]
    fn bounded_streams_truncate_once_and_evict_only_completed_output() {
        let hub = Outputs::default();
        let id = hub.open("p", "t").unwrap();
        for _ in 1..128 {
            hub.open("p", "t").unwrap();
        }
        assert!(hub.open("p", "t").is_none());
        let body = "a".repeat(128 * 1024 - 2);
        hub.append(&id, &body);
        hub.append(&id, "🌱");
        hub.append(&id, "x");
        assert_eq!(
            hub.finish(&id, None),
            Some(json!(format!("{body}\n[命令输出已达到保留上限]")))
        );
        let next = hub.open("p", "t").unwrap();
        assert_eq!(hub.finish(&next, Some("完整结果")), Some(json!("完整结果")));
    }
}
