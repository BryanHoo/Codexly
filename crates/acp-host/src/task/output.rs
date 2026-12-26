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
    head: String,
    reset_at: usize,
    units: usize,
    bytes: usize,
    changed: watch::Sender<()>,
    done: CancellationToken,
}

impl Stream {
    fn append(&mut self, delta: &str, archive: impl FnOnce(&str)) {
        if self.done.is_cancelled() || delta.is_empty() {
            return;
        }
        self.units += delta.encode_utf16().count();
        self.bytes += delta.len();
        self.text.push_str(delta);
        // 首次滚动时交出全部原文，此后只归档新增量。视图按 UTF-8 控制内存，游标始终指向原文的 UTF-16 位置。
        if !self.head.is_empty() {
            archive(delta);
        } else if self.text.len() > 128 * 1024 {
            self.head = self.text[..self.text.floor_char_boundary(32 * 1024)].to_owned();
            archive(&self.text);
        }
        if self.text.len() > 128 * 1024 {
            self.text = self
                .text
                .split_off(self.text.ceil_char_boundary(self.text.len() - 64 * 1024));
            self.reset_at = self.units;
        }
        if self.changed.receiver_count() > 0 {
            self.changed.send_replace(());
        }
    }

    fn preview(&self) -> String {
        if self.head.is_empty() {
            self.text.clone()
        } else {
            format!("{}\n…[中间日志已折叠]…\n{}", self.head, self.text)
        }
    }

    fn page(&self, cursor: usize) -> Option<Value> {
        // 从尾部定位增量，避免每次续读都扫描完整日志；拒绝切开代理对的游标。
        let mut rest = self.units.checked_sub(cursor)?;
        if cursor < self.reset_at {
            return Some(
                json!({"cursor":self.units,"text":self.preview(),"reset":true,"done":self.done.is_cancelled()}),
            );
        }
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
            head: String::new(),
            reset_at: 0,
            units: 0,
            bytes: 0,
            changed: watch::channel(()).0,
            done: CancellationToken::new(),
        });
        Some(id)
    }

    pub(super) fn append(&self, id: &str, text: &str, archive: impl FnOnce(&str)) {
        if let Some(stream) = self.0.borrow_mut().iter_mut().rev().find(|s| s.id == id) {
            stream.append(text, archive);
        }
    }

    pub(super) fn finish(
        &self,
        id: &str,
        fallback: Option<&str>,
        archive: impl FnOnce(&str),
    ) -> Option<Value> {
        let mut streams = self.0.borrow_mut();
        let stream = streams
            .iter_mut()
            .find(|s| s.id == id && !s.done.is_cancelled())?;
        // 有些 Agent 的完成帧还包含最后几行。仅在原长度处核对已显示的首尾后补差，避免重复落盘。
        if let Some(full) = fallback
            && full.len() > stream.bytes
            && let Some((before, extra)) = full.split_at_checked(stream.bytes)
            && before.starts_with(&stream.head)
            && before.ends_with(&stream.text)
        {
            stream.append(extra, archive);
        }
        stream.done.cancel();
        (!stream.text.is_empty()).then(|| Value::String(stream.preview()))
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
            // 读者在共享传输入队前取得许可，无需为每次长轮询扫描全部日志流。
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
        let (result, ()) = tokio::join!(biased; read(),async{hub.append(&id, "🌱", |_| {});hub.append(&id, "a", |_| {});});
        assert_eq!(result, Some(json!({"cursor":3,"text":"🌱a","done":false})));
        let tail = json!({"outputId":id,"cursor":3});
        let (result, ()) = tokio::join!(biased;hub.read("p","t",&tail,CancellationToken::new()),async{hub.release("p")});
        assert_eq!(result, Some(Value::Null));
        assert_eq!(read().await, Some(Value::Null));
    }

    #[test]
    fn bounded_streams_keep_the_last_error_and_evict_only_completed_output() {
        let hub = Outputs::default();
        let id = hub.open("p", "t").unwrap();
        for _ in 1..128 {
            hub.open("p", "t").unwrap();
        }
        assert!(hub.open("p", "t").is_none());
        let body = "a".repeat(128 * 1024 - 2);
        hub.append(&id, &body, |_| {});
        hub.append(&id, "🌱", |_| {});
        hub.append(&id, "最后错误", |_| {});
        let page = hub.0.borrow().front().unwrap().page(0).unwrap();
        assert_eq!(page["cursor"], body.len() + 6);
        assert_eq!(page["reset"], true);
        let text = page["text"].as_str().unwrap();
        assert!(text.starts_with("aaa") && text.ends_with("🌱最后错误"));
        assert!(text.len() < body.len());
        assert_eq!(hub.finish(&id, None, |_| {}), Some(page["text"].clone()));
        let next = hub.open("p", "t").unwrap();
        assert_eq!(
            hub.finish(&next, Some("完整结果"), |_| {}),
            Some(json!("完整结果"))
        );
    }
}
