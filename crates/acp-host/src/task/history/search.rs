use super::*;

struct Search {
    task: String,
    query: String,
    limit: usize,
    cursor: Option<String>,
    offset: u64,
}

impl Search {
    fn parse(id: &str, p: &Value) -> Option<Self> {
        let input = &p["input"];
        let limit = match p["limit"].as_u64()? {
            1 => 1,
            30 => 30,
            _ => return None,
        };
        if p.as_object()?.len() != 3
            || input
                .as_object()?
                .keys()
                .any(|k| !matches!(k.as_str(), "query" | "cursor"))
        {
            return None;
        }
        let raw = input["query"].as_str()?;
        let query = raw.trim();
        if query.is_empty() || raw.encode_utf16().take(1025).count() > 1024 {
            return None;
        }
        let (cursor, offset) = if let Some(cursor) = input.get("cursor") {
            let raw = cursor.as_str()?;
            if raw.encode_utf16().take(8193).count() > 8192 {
                return None;
            }
            let state: Value = serde_json::from_str(raw).ok()?;
            if state["task"] != id || state["query"] != query {
                return None;
            }
            (
                Some(state["page"].as_str()?.to_owned()),
                state["offset"].as_u64().filter(|n| *n <= SAFE)?,
            )
        } else {
            (None, 0)
        };
        Some(Self {
            task: id.to_owned(),
            query: query.to_owned(),
            limit,
            cursor,
            offset,
        })
    }

    fn response(&self, data: Vec<Value>, page: Value, offset: u64) -> Value {
        let next = page.as_str().map(|page| {
            json!({"task":self.task,"query":self.query,"page":page,"offset":offset}).to_string()
        });
        json!({"data":data,"nextCursor":next})
    }

    fn scan(
        &self,
        dir: &Path,
        key: &str,
        owned: bool,
        cancel: &CancellationToken,
    ) -> Option<Value> {
        let Some(mut pages) = open_pages(dir, key, self.cursor.as_deref())? else {
            return Some(self.response(vec![], Value::Null, 0));
        };
        let needle = self.query.to_lowercase();
        let mut skip = self.offset;
        while !cancel.is_cancelled() {
            let cursor = pages.cursor(key)?;
            let (mut turns, next) = pages.next(key)?;
            if owned {
                replay::legacy::repair(dir, key, &self.task, &mut turns, cancel);
            }
            let mut data = Vec::new();
            let mut offset = 0;
            for turn in &turns {
                for item in turn["items"].as_array()? {
                    if cancel.is_cancelled() {
                        return None;
                    }
                    // 只搜索可见消息。思考、工具入参、输出和附件中的同名字段不能进入摘要。
                    if item["type"] != "message" {
                        continue;
                    }
                    let text = item["text"].as_str()?;
                    let folded = text.to_lowercase();
                    let mut chars = text.char_indices();
                    let (mut start, mut end, mut lower_end) = (0, 0, 0);
                    for (at, _) in folded.match_indices(&needle) {
                        if cancel.is_cancelled() {
                            return None;
                        }
                        if offset < skip {
                            offset += 1;
                            continue;
                        }
                        if data.len() == self.limit {
                            return Some(self.response(data, cursor, offset));
                        }
                        // İ 等字符的小写映射会改变字节长度。单向推进原文，保留完整字符边界。
                        let mut locate = |pos| {
                            while lower_end <= pos {
                                let (i, c) = chars.next()?;
                                start = i;
                                end = i + c.len_utf8();
                                lower_end += c.to_lowercase().map(char::len_utf8).sum::<usize>();
                            }
                            Some((start, end))
                        };
                        let left = locate(at)?.0;
                        let right = locate(at + needle.len() - 1)?.1;
                        let mut hit = snippet(text, left, right);
                        hit["turnId"] = json!(turn["id"].as_str()?);
                        hit["itemId"] = json!(item["id"].as_str()?);
                        hit["turnCursor"] = cursor.clone();
                        data.push(hit);
                        offset += 1;
                    }
                }
            }
            if !data.is_empty() || next.is_null() {
                return Some(self.response(data, next, 0));
            }
            skip = 0;
        }
        None
    }
}

fn snippet(text: &str, start: usize, end: usize) -> Value {
    let left = text[..start]
        .char_indices()
        .rev()
        .nth(47)
        .map_or(0, |(i, _)| i);
    let right = text[end..]
        .char_indices()
        .nth(96)
        .map_or(text.len(), |(i, _)| end + i);
    let prefix = if left > 0 { "…" } else { "" };
    let suffix = if right < text.len() { "…" } else { "" };
    // 两端的高亮范围都使用 JS UTF-16 偏移，截取上下文时则按 Unicode 字符计数。
    let from = usize::from(left > 0) + text[left..start].encode_utf16().count();
    let to = from + text[start..end].encode_utf16().count();
    json!({"snippet":format!("{prefix}{}{suffix}",&text[left..right]),"snippetMatchRange":{"start":from,"end":to}})
}

// 并发恢复期间不抢租约、不启动第二个 Agent，也不修补磁盘。没有已提交记录时交还常规路径。
pub(in crate::task) async fn cached(
    host: &Host,
    scope: &Value,
    p: &Value,
    id: &str,
    cancel: CancellationToken,
) -> Option<Value> {
    let search = Search::parse(id, p)?;
    metadata(host, scope, id, &cancel).await?;
    let (key, dir) = location(host, id).await?;
    tokio::task::spawn_blocking(move || {
        if read_head(&dir)?["end"].as_u64()? == 0 {
            return None;
        }
        search.scan(&dir, &key, false, &cancel)
    })
    .await
    .ok()?
}

pub(in crate::task) async fn request(
    host: &Host,
    view: &mut views::View,
    scope: &Value,
    p: &Value,
    id: &str,
    cancel: CancellationToken,
) -> Option<Value> {
    let search = Search::parse(id, p)?;
    let task = metadata(host, scope, id, &cancel).await?;
    let (key, dir, owned) = acquire(host, view, id).await?;
    // 仅首次冷搜索可回放。带游标时必须沿用原代际，不能将失效游标静默重置到新历史。
    if search.cursor.is_none() && task["sessionId"].is_string() && view.running.is_none() {
        let path = dir.clone();
        let head = tokio::task::spawn_blocking(move || read_head(&path))
            .await
            .ok()??;
        if head.is_null() || head["end"] == 0 {
            if !owned
                || view
                    .live
                    .as_ref()
                    .is_some_and(|live| live.background.busy())
            {
                return None;
            }
            let _slot = tokio::select! {
                biased;
                _ = cancel.cancelled() => return None,
                slot = host.cold_searches.acquire() => slot.ok()?,
            };
            view.close_session().await;
            replay::load(host, scope, &task, &key, &dir, &cancel, (head, None)).await?;
        }
    }
    tokio::task::spawn_blocking(move || {
        let page = search.scan(&dir, &key, owned, &cancel)?;
        if cancel.is_cancelled() {
            return None;
        }
        if owned && !page["data"].as_array()?.is_empty() {
            cache::protect_hit(&dir);
        }
        Some(page)
    })
    .await
    .ok()?
}
