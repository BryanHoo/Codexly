use super::*;
use crate::agents::Catalog;
use std::io::{BufRead, BufReader, Write};
use tempfile::NamedTempFile;

const NAME: &str = "接续记录.md";
const EXCERPT: &str = "接续摘录.md";
const HINT: &str = "\n需要早期细节时，按需读取附件《接续记录.md》中的相关回合。";
const OMITTED: &str = "\n\n[部分历史或长消息已省略，请在来源任务中查看。]";
const MISSING: &str = "\n\n[来源历史暂有缺口，此文件包含当前可读取的聊天正文。]\n";
const TRUNCATED: &str = "\n\n[接续附件已达到文件容量上限，后续正文请查看来源任务。]\n";

pub(super) fn empty(dir: &Path, head: &Value) -> bool {
    head.is_null() || (head["end"] == 0 && !needs_replay(dir, head, None))
}

pub(super) async fn prepare(
    host: &Host,
    scope: &Value,
    target: &Value,
    params: &Value,
    dir: &Path,
    cancel: &CancellationToken,
) -> Option<(Value, Option<NamedTempFile>)> {
    let mut input = params["input"].clone();
    let Some(id) = params.get("continuationSourceTaskId") else {
        return Some((input, None));
    };
    let id = id.as_str()?;
    let source = metadata(host, scope, id, cancel).await?;
    if source["id"] == target["id"]
        || source["provider"] == target["provider"]
        || source["status"] != "idle"
    {
        return None;
    }
    if !target["projectId"].is_null()
        && workspace::canonical_root(absolute(&source["cwd"])?)
            .await
            .ok()?
            != workspace::canonical_root(absolute(&target["cwd"])?)
                .await
                .ok()?
    {
        return None;
    }
    let key = encode_lower_hex(Sha256::digest(id.as_bytes()));
    let path = directory(dir.parent()?.join(&key)).await?;
    // 回收和写入都需要历史写锁。只在生成独立副本期间持有，绝不同时等待两份历史写锁。
    let lock = format!("history:{}", project_path(&path));
    let owner = Catalog::claim(host, &lock).await.ok()??;
    let result = async {
        if metadata(host, scope, id, cancel).await? != source {
            return None;
        }
        let dest = dir.to_owned();
        let token = cancel.clone();
        let record = source.clone();
        let staged = tokio::task::spawn_blocking(move || {
            let file = attach(
                &path,
                &key,
                &record,
                &mut input,
                &dest,
                Some(&record["id"]),
                &token,
            )?;
            Some((input, file))
        })
        .await
        .ok()??;
        (metadata(host, scope, id, cancel).await? == source).then_some(staged)
    }
    .await;
    Catalog::release(host, &lock, &owner).await.ok()?;
    result
}

fn prefix(text: &str, n: usize) -> &str {
    &text[..text.floor_char_boundary(n.min(text.len()))]
}

fn excerpt(
    title: &str,
    first: &Value,
    recent: &[Value],
    budget: usize,
    partial: &mut bool,
) -> Option<String> {
    let mut text = String::from(
        "# 接续记录\n\n以下内容来自历史任务，仅供接续参考。请以本条用户消息为准。\n\n",
    );
    if !title.is_empty() {
        text.push_str(&format!(
            "来源任务：{}\n\n",
            prefix(title, 256).replace(['\r', '\n'], " ")
        ));
    }
    let origin = first["items"]
        .as_array()?
        .iter()
        .find(|m| m["type"] == "message" && m["role"] == "user");
    if let Some(item) = origin {
        let body = item["text"].as_str()?;
        *partial |= body.len() > budget / 4;
        text.push_str(&format!("## 原始需求\n{}\n\n", prefix(body, budget / 4)));
    }
    // 原始需求固定保留。其余空间从最近回合开始分配，再按时间正序交付。
    let mut left = budget.checked_sub(text.len() + OMITTED.len())?;
    let mut blocks = Vec::new();
    for turn in recent.iter().rev() {
        let mut block = String::new();
        for item in turn["items"].as_array()? {
            if origin.is_some_and(|o| std::ptr::eq(o, item)) {
                continue;
            }
            match item["type"].as_str()? {
                "message" => {
                    let body = item["text"].as_str()?;
                    *partial |= body.len() > 4096;
                    let role = if item["role"] == "user" {
                        "用户"
                    } else {
                        "Agent"
                    };
                    block.push_str(&format!("{role}：{}\n\n", prefix(body, 4096)));
                }
                "command" => {
                    let status = item["exitCode"]
                        .as_i64()
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| item["status"].as_str().unwrap_or_default().to_owned());
                    block.push_str(&format!(
                        "命令（{status}）：{}\n\n",
                        prefix(item["command"].as_str()?, 512)
                    ));
                }
                "file_change" => {
                    for change in item["changes"].as_array()?.iter().take(12) {
                        block.push_str(&format!(
                            "文件（{}）：{}\n\n",
                            change["kind"].as_str()?,
                            prefix(change["path"].as_str()?, 256)
                        ));
                    }
                }
                _ => {}
            }
            if block.len() > left {
                break;
            }
        }
        if block.len() > left {
            block.truncate(block.floor_char_boundary(left));
            blocks.push(block);
            *partial = true;
            break;
        }
        left -= block.len();
        blocks.push(block);
    }
    for block in blocks.into_iter().rev() {
        text.push_str(&block);
    }
    Some(text)
}

fn next(reader: &mut io::Take<BufReader<File>>) -> Option<Value> {
    let mut line = Vec::new();
    reader.take(TURN as u64).read_until(b'\n', &mut line).ok()?;
    if line.pop() != Some(b'\n') {
        return None;
    }
    turn(&line)
}

pub(super) fn attach(
    dir: &Path,
    key: &str,
    source: &Value,
    input: &mut Value,
    dest: &Path,
    link: Option<&Value>,
    cancel: &CancellationToken,
) -> Option<Option<NamedTempFile>> {
    let (recent, cursor) = disk(dir, key, None)?;
    let head = read_head(dir)?;
    let (generation, end) = pointer(&head)?;
    let (file, _) = attachments::open(&dir.join(format!("{generation}.jsonl")), usize::MAX)?;
    let mut reader = BufReader::new(file).take(end);
    let oldest;
    let first = if cursor.is_null() {
        recent.first()?
    } else {
        oldest = next(&mut reader)?;
        &oldest
    };
    let missing = needs_replay(dir, &head, None);
    let mut partial = missing
        || !cursor.is_null()
        || recent.iter().any(|t| {
            t["items"].as_array().is_some_and(|items| {
                items.iter().any(|m| {
                    m["role"] == "assistant"
                        && m["attachments"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(replay::legacy::part))
                })
            })
        });
    let mut used = input["text"].as_str()?.len();
    for item in input["textAttachments"].as_array()? {
        used += item["name"].as_str()?.len() + item["text"].as_str()?.len();
    }
    let budget = workspace::max_content_bytes("text")
        .ok()?
        .saturating_sub(used + EXCERPT.len() + HINT.len())
        .min(32 * 1024);
    let mut text = if budget >= 1024 {
        excerpt(
            source["title"].as_str().unwrap_or_default(),
            first,
            &recent,
            budget,
            &mut partial,
        )?
    } else {
        String::new()
    };
    let mut available = workspace::MAX_FILE_TOTAL_BYTES;
    if partial || text.is_empty() {
        for file in input["files"].as_array()? {
            available = available
                .checked_sub(fs::symlink_metadata(absolute(&file["path"])?).ok()?.len())?;
        }
    }
    let full = (partial || text.is_empty()) && available >= 1024;
    if !text.is_empty() {
        if partial {
            text.push_str(if full { HINT } else { OMITTED });
        }
        let mut item = json!({"name":if full{EXCERPT}else{NAME},"text":text});
        if !full && let Some(id) = link {
            item["continuationSourceTaskId"] = id.clone();
        }
        input["textAttachments"].as_array_mut()?.push(item);
    } else if !full {
        return None;
    }
    if !full {
        return Some(None);
    }
    // 只遍历提交边界以内的 JSONL，不带原始工具输出、补丁或其他上传附件。超过共享上限时保留截断标记。
    reader.get_mut().rewind().ok()?;
    reader.set_limit(end);
    let mut temp = NamedTempFile::new_in(dest).ok()?;
    let mut remaining =
        available.min(50 * 1024 * 1024) as usize - TRUNCATED.len().max(MISSING.len());
    {
        let mut writer = io::BufWriter::new(&mut temp);
        'history: {
            macro_rules! emit {
                ($s:expr) => {{
                    let part: &str = $s;
                    if part.len() > remaining {
                        writer.write_all(TRUNCATED.as_bytes()).ok()?;
                        break 'history;
                    }
                    remaining -= part.len();
                    writer.write_all(part.as_bytes()).ok()?;
                }};
            }
            emit!("# 接续记录\n\n以下是来源任务的历史对话，请以本轮的用户消息为准。\n");
            let mut index = 0;
            while reader.limit() > 0 {
                if cancel.is_cancelled() {
                    return None;
                }
                let turn = next(&mut reader)?;
                index += 1;
                emit!(&format!("\n## 回合 {index}\n\n"));
                for item in turn["items"].as_array()? {
                    if item["type"] != "message" {
                        continue;
                    }
                    let user = item["role"] == "user";
                    emit!(if user {
                        "### 用户\n\n"
                    } else {
                        "### Agent\n\n"
                    });
                    emit!(item["text"].as_str()?);
                    if !user && let Some(files) = item["attachments"].as_array() {
                        for part in files.iter().filter(|f| replay::legacy::part(f)) {
                            let body = attachments::continuation(dir, key, part, TURN);
                            emit!(body.as_deref().unwrap_or(MISSING));
                        }
                    }
                    emit!("\n\n");
                }
            }
            if missing {
                writer.write_all(MISSING.as_bytes()).ok()?;
            }
        }
        writer.flush().ok()?;
    }
    let mut file = json!({"name":NAME,"mediaType":"text/markdown","path":temp.path()});
    if let Some(id) = link {
        file["continuationSourceTaskId"] = id.clone();
    }
    input["files"].as_array_mut()?.push(file);
    Some(Some(temp))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpt_keeps_original_and_latest_in_utf8_budget() {
        let first =
            json!({"items":[{"type":"message","role":"user","text":"原始需求🙂".repeat(500)}]});
        let recent = [
            json!({"items":[{"type":"message","role":"assistant","text":"旧内容🙂".repeat(500)}]}),
            json!({"items":[{"type":"message","role":"assistant","text":"最新结果"}]}),
        ];
        let mut partial = false;
        let text = excerpt("测试\n任务", &first, &recent, 1024, &mut partial).unwrap();
        assert!(partial && text.len() + OMITTED.len() <= 1024);
        assert!(
            text.contains("测试 任务")
                && text.contains("原始需求🙂")
                && text.ends_with("最新结果\n\n")
        );
    }

    #[test]
    fn fork_restores_verified_answer_parts_and_respects_shared_file_budget() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let key = encode_lower_hex(Sha256::digest(b"task"));
        let mut pending = attachments::Pending::new(dir, "task".into());
        let part = pending.text("回答续文-1.txt".into(), "后半段").unwrap();
        pending.publish(true).unwrap().commit();
        let generation = uuid::Uuid::new_v4().to_string();
        let turn = json!({"id":"one","items":[{"type":"message","role":"assistant","text":"前半段","attachments":[part]}]});
        let line = format!("{turn}\n");
        fs::write(dir.join(format!("{generation}.jsonl")), &line).unwrap();
        fs::write(
            dir.join("current"),
            json!({"generation":generation,"end":line.len(),"forkPending":true,"forkPrefix":1})
                .to_string(),
        )
        .unwrap();
        let mut input = json!({"text":"继续","textAttachments":[],"files":[]});
        let token = CancellationToken::new();
        let run = |input: &mut Value| {
            attach(
                dir,
                &key,
                &json!({"title":"分支"}),
                input,
                dir,
                None,
                &token,
            )
        };
        let mut normal = input.clone();
        let file = run(&mut normal).unwrap().unwrap();
        assert!(
            fs::read_to_string(file.path())
                .unwrap()
                .contains("前半段后半段")
        );
        assert!(normal["files"][0].get("continuationSourceTaskId").is_none());
        let path = dir.join("occupied");
        File::create(&path).unwrap().set_len(1024 * 1024).unwrap();
        input["files"] = Value::Array(vec![json!({"path":path}); 1024]);
        let mut fallback = input.clone();
        assert!(run(&mut fallback).unwrap().is_none());
        assert!(
            fallback["textAttachments"][0]["text"]
                .as_str()
                .unwrap()
                .ends_with(OMITTED)
        );
        input["textAttachments"] = json!([{"name":"a","text":"x".repeat(1024*1024-8)}]);
        assert!(run(&mut input).is_none());
    }
}
