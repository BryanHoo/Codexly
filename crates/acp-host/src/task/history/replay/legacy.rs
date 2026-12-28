use super::*;

const RECORD: &str =
    "接续记录.md\n# 接续记录\n\n以下内容来自历史任务，仅供接续参考。请以本条用户消息为准。\n\n";
const INLINE: usize = 512 * 1024;
const MAX_TEXT: usize = INLINE + 12 * 1024 * 1024;

pub(in crate::task::history) fn part(file: &Value) -> bool {
    file["kind"] == "text"
        && file["name"]
            .as_str()
            .and_then(|s| s.strip_prefix("回答续文-")?.strip_suffix(".txt"))
            .is_some_and(|s| {
                !s.is_empty() && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())
            })
}

fn restore(
    dir: &Path,
    key: &str,
    task: &str,
    item: &mut Value,
    remaining: &mut usize,
    cancel: &CancellationToken,
) -> Option<()> {
    let original = item["text"].as_str()?;
    let image = original.contains("[@image](data:image/");
    if !image && !original.contains(RECORD) {
        return None;
    }
    let files = match item.get("attachments") {
        Some(value) => value.as_array()?.as_slice(),
        None => &[],
    };
    let mut pending = attachments::Pending::for_page(dir, task);
    let mut text = original.to_owned();
    let mut added = Vec::new();
    if image {
        // 仅拼接自动生成且连续的分片，内容缺失或校验失败时保留整条原消息。
        for (index, file) in files.iter().filter(|file| part(file)).enumerate() {
            if cancel.is_cancelled() || file["name"] != format!("回答续文-{}.txt", index + 1) {
                return None;
            }
            text.push_str(&attachments::continuation(
                dir,
                key,
                file,
                MAX_TEXT.checked_sub(text.len())?,
            )?);
        }
        let mut turn = Turn::default();
        turn.user_text(&text, &mut pending)?;
        if !turn.user_files.is_empty() && turn.user.len() <= INLINE {
            text = turn.user;
            added.extend(turn.user_files.into_iter().map(|(_, _, file)| file));
        } else {
            return None;
        }
    }
    // 只拆分完整的应用文件头，不从消息推断来源任务或授予跨任务访问权。
    if let Some(start) = text.find(RECORD) {
        let body = &text[start + "接续记录.md\n".len()..];
        added.push(pending.text("接续记录.md".into(), body)?);
        text.truncate(start);
    }
    let mut kept: Vec<_> = files
        .iter()
        .filter(|f| !image || !part(f))
        .cloned()
        .collect();
    for file in added {
        if !kept.iter().any(|f| f["id"] == file["id"]) {
            kept.push(file);
        }
    }
    // 续文重新内联、图片变为卡片都可能扩大响应。按转义后的 JSON 字节扣减整页增量。
    let mut restored = item.clone();
    restored["text"] = Value::String(text);
    restored["attachments"] = Value::Array(kept);
    let growth = serde_json::to_vec(&restored)
        .ok()?
        .len()
        .saturating_sub(serde_json::to_vec(item).ok()?.len());
    let left = remaining.checked_sub(growth)?;
    let publication = pending.publish(true)?;
    if cancel.is_cancelled() {
        return None;
    }
    publication.commit();
    *remaining = left;
    *item = restored;
    Some(())
}

// 老缓存没有收发双方字段。只在交付副本中移除同回合、同 ID、同正文的父级镜像。
// 重新回放后还可能有新版说明和回复，必须核对同一子会话才可省略对应的旧消息。
pub(in crate::task::history) fn hide_claude_mirrors(items: &mut Vec<Value>) {
    fn scope(id: &str) -> (&str, &str) {
        id.strip_prefix("acp:child:")
            .and_then(|id| id.split_once(':'))
            .unwrap_or(("", id))
    }
    if !items.iter().any(|item| {
        item["id"]
            .as_str()
            .is_some_and(|id| id.contains(":acp:delegation:"))
    }) {
        return;
    }
    let mut copies = std::collections::HashSet::new();
    for item in items.iter() {
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        let (child, message) = scope(id);
        if child.is_empty() {
            continue;
        }
        if item["type"] == "acp_subagent"
            && let Some(call) = item["parentToolCallId"].as_str()
            && let Some(prompt) = item["description"].as_str()
        {
            copies.insert((child, call, prompt));
        } else if let Some(text) = item["text"].as_str() {
            if let Some(call) = message.strip_prefix("acp:delegation:") {
                copies.insert(("", call, text));
            } else if let Some(call) = message.strip_prefix("acp:message:assistant:") {
                copies.insert((child, call, text));
            }
        }
    }
    let duplicates: Vec<_> = items
        .iter()
        .enumerate()
        .filter_map(|(i, item)| {
            let (child, message) = scope(item["id"].as_str()?);
            let call = message.strip_prefix("acp:delegation:")?;
            (item["type"] == "message"
                && item.get("attachments").is_none()
                && copies.contains(&(child, call, item["text"].as_str()?)))
            .then_some(i)
        })
        .collect();
    for index in duplicates {
        items[index] = Value::Null;
    }
    items.retain(|item| !item.is_null());
}

pub(in crate::task::history) fn repair(
    dir: &Path,
    key: &str,
    task: &str,
    turns: &mut [Value],
    cancel: &CancellationToken,
) {
    // 原页最多 4 MiB，另留 2 MiB 给新增内容，避免挤满宿主的 8 MiB 输出队列。
    let mut remaining = PAGE / 2;
    for turn in turns {
        if !turn["id"]
            .as_str()
            .is_some_and(|s| s.starts_with("acp:history:"))
        {
            continue;
        }
        if let Some(items) = turn["items"].as_array_mut() {
            for item in items {
                if cancel.is_cancelled() {
                    return;
                }
                if item["type"] == "message" && item["role"] == "user" {
                    let _ = restore(dir, key, task, item, &mut remaining, cancel);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_cache_only_hides_matching_parent_copies() {
        let message = |id: &str, text: &str| json!({"id":id,"type":"message","text":text});
        let child = message("acp:child:one:acp:delegation:q", "检查");
        let other = message("acp:delegation:r", "检查");
        let changed = message("acp:delegation:q", "另一个问题");
        let mut items = vec![
            message("acp:delegation:q", "检查"),
            child.clone(),
            other.clone(),
            changed.clone(),
        ];
        hide_claude_mirrors(&mut items);
        assert_eq!(items, vec![child, other, changed]);
    }

    #[test]
    fn claude_rebuilt_cache_keeps_one_copy_of_each_child_message() {
        let card = json!({"id":"acp:child:one:","type":"acp_subagent","description":"检查","parentToolCallId":"launch"});
        let reply = json!({"id":"acp:child:one:acp:message:assistant:report","type":"message","text":"完成"});
        let other =
            json!({"id":"acp:child:two:acp:delegation:report","type":"message","text":"完成"});
        let mut items = vec![
            card.clone(),
            json!({"id":"acp:child:one:acp:delegation:launch","type":"message","text":"检查"}),
            json!({"id":"acp:child:one:acp:delegation:report","type":"message","text":"完成"}),
            reply.clone(),
            other.clone(),
        ];
        hide_claude_mirrors(&mut items);
        assert_eq!(items, vec![card, reply, other]);
    }

    #[test]
    fn history_legacy_expansion_preserves_original_when_page_budget_is_full() {
        let tmp = tempfile::tempdir().unwrap();
        let original = json!({"type":"message","role":"user","text":"[@image](data:image/gif;base64,R0lGODlh)"});
        let mut item = original.clone();
        let mut remaining = 0;
        assert!(
            restore(
                tmp.path(),
                "key",
                "t",
                &mut item,
                &mut remaining,
                &CancellationToken::new()
            )
            .is_none()
        );
        assert_eq!(item, original);
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
    }
}
