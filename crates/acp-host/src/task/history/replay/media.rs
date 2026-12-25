use super::*;
use base64::engine::general_purpose::STANDARD_PAD_INDIFFERENT;
use std::borrow::Cow;

#[derive(Default)]
pub(in crate::task::history) struct Budget {
    count: u64,
    bytes: u64,
}

pub(super) enum Block<'a> {
    Text(Cow<'a, str>),
    Attachment(&'static str, Value),
}

fn filename(uri: &Value) -> Option<&str> {
    let name = uri
        .as_str()?
        .split(['?', '#'])
        .next()?
        .rsplit('/')
        .next()?
        .trim();
    if name.is_empty() {
        return None;
    }
    Some(overflow::prefix(name, 255))
}

impl Turn {
    pub(super) fn user_text(
        &mut self,
        text: &str,
        pending: &mut attachments::Pending,
    ) -> Option<()> {
        const MARKER: &str = "[@image](data:image/";
        let mut markers = text.match_indices(MARKER).peekable();
        let mut start = 0;
        // 每段只扫描到下一个标记，避免大量残缺链接反复扫描长后缀。
        while let Some((offset, _)) = markers.next() {
            if self.media.count >= workspace::MAX_IMAGES {
                break;
            }
            let end = markers.peek().map_or(text.len(), |m| m.0);
            let segment = &text[offset + MARKER.len()..end];
            let Some((link, rest)) = segment.split_once(')') else {
                continue;
            };
            let Some((subtype, data)) = link.split_once(";base64,") else {
                continue;
            };
            if !matches!(subtype, "png" | "jpeg" | "gif" | "webp")
                || data.len() > workspace::max_content_bytes("image").ok()?.div_ceil(3) * 4
            {
                continue;
            }
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) else {
                continue;
            };
            let mime = workspace::media_type("", &bytes);
            // 标记可能是用户提供的代码示例。只有声明与文件头一致才移出正文。
            if mime.strip_prefix("image/") != Some(subtype)
                || bytes.len() > workspace::max_content_bytes("image").ok()?
                || self.media.bytes + bytes.len() as u64 > workspace::MAX_FILE_TOTAL_BYTES
            {
                continue;
            }
            self.media.count += 1;
            self.media.bytes += bytes.len() as u64;
            let file = pending.save(&format!("图片.{subtype}"), "image", mime, &bytes)?;
            self.append_user(&text[start..offset])?;
            self.user_files.push((self.user.len(), "[图片]", file));
            start = end - rest.len();
        }
        self.append_user(&text[start..])
    }
}

impl Budget {
    // 附件引用只能由本地仓储生成，不能信任 Agent 发送的路径和附件编号。
    pub(in crate::task::history) fn rich(u: &Value) -> bool {
        u["sessionUpdate"] == "agent_message_chunk" && u["content"]["type"] != "text"
    }

    pub(super) fn message(
        &mut self,
        u: &mut Value,
        pending: &mut attachments::Pending,
    ) -> Option<Option<Value>> {
        if !Self::rich(u) {
            return Some(None);
        }
        match self.project(&u["content"], pending)? {
            Block::Text(text) => {
                u["content"] = json!({"type":"text","text":text});
                Some(None)
            }
            Block::Attachment(_, file) => {
                u["content"] = Value::Null;
                Some(Some(file))
            }
        }
    }

    pub(in crate::task::history) async fn live(
        &mut self,
        dir: &Path,
        task: &str,
        u: &mut Value,
    ) -> Option<Option<Value>> {
        // 普通文本不切换线程。媒体按通知顺序解码并发布，客户端收到引用时即可读取。
        let mut update = u.take();
        let mut budget = std::mem::take(self);
        let mut pending = attachments::Pending::new(dir, task.to_owned());
        let (next, update, file) = tokio::task::spawn_blocking(move || {
            let file = budget.message(&mut update, &mut pending)?;
            pending.publish(true)?.commit();
            Some((budget, update, file))
        })
        .await
        .ok()??;
        *self = next;
        *u = update;
        Some(file)
    }

    pub(super) fn project<'a>(
        &mut self,
        block: &'a Value,
        pending: &mut attachments::Pending,
    ) -> Option<Block<'a>> {
        let kind = block["type"].as_str()?;
        let (label, encoded, uri) = match kind {
            "text" => return Some(Block::Text(block["text"].as_str()?.into())),
            "resource_link" => {
                return Some(Block::Text(
                    format!("[{}]({})", block["name"].as_str()?, block["uri"].as_str()?).into(),
                ));
            }
            "resource" => {
                let resource = &block["resource"];
                if let Some(text) = resource["text"].as_str() {
                    return Some(Block::Text(text.into()));
                }
                ("[资源]", resource["blob"].as_str()?, &resource["uri"])
            }
            "image" => ("[图片]", block["data"].as_str()?, &block["uri"]),
            "audio" => ("[音频]", block["data"].as_str()?, &Value::Null),
            _ => return None,
        };
        // 无效块同样消耗解码预算。无效媒体沿用 TS 占位符，磁盘故障则中止回放。
        let fallback = Some(Block::Text(label.into()));
        let size = encoded.trim_end_matches('=').len() as u64 * 3 / 4;
        if size == 0
            || self.count >= workspace::MAX_IMAGES
            || self.bytes + size > workspace::MAX_FILE_TOTAL_BYTES
        {
            return fallback;
        }
        self.count += 1;
        self.bytes += size;
        let Ok(bytes) = STANDARD_PAD_INDIFFERENT.decode(encoded) else {
            return fallback;
        };
        let mut mime = "application/octet-stream";
        let mut storage = "file";
        let name = match kind {
            "image" => {
                // 只信任图片文件头，不支持预览的格式降为通用下载。
                let detected = workspace::media_type("", &bytes);
                if detected.starts_with("image/") {
                    storage = "image";
                    mime = detected;
                }
                if let Some(name) = filename(uri) {
                    name.to_owned()
                } else {
                    let declared = block["mimeType"].as_str().unwrap_or_default();
                    match declared.to_ascii_lowercase().as_str() {
                        "image/png" | "image/jpeg" | "image/gif" | "image/webp" => {
                            format!("图片.{}", &declared[6..])
                        }
                        _ => "图片".to_owned(),
                    }
                }
            }
            "audio" => {
                let declared = block["mimeType"].as_str()?.to_ascii_lowercase();
                if let Some(sub) = attachments::audio_type(&declared) {
                    let ext = match sub {
                        "mpeg" => "mp3",
                        "x-wav" => "wav",
                        s => s,
                    };
                    return Some(Block::Attachment(
                        label,
                        pending.save(&format!("音频.{ext}"), "file", &declared, &bytes)?,
                    ));
                }
                "音频".to_owned()
            }
            _ => filename(uri).unwrap_or("资源").to_owned(),
        };
        Some(Block::Attachment(
            label,
            pending.save(&name, storage, mime, &bytes)?,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_media_bounds_decoding_and_rechecks_image_headers() {
        let dir = tempfile::tempdir().unwrap();
        let mut pending = attachments::Pending::new(dir.path(), "t".into());
        let mut budget = Budget::default();
        let audio = json!({"type":"audio","mimeType":"AUDIO/MPEG","data":"YWJj"});
        let Some(Block::Attachment(_, item)) = budget.project(&audio, &mut pending) else {
            panic!()
        };
        assert_eq!(item["mediaType"], "audio/mpeg");
        assert_eq!(item["name"], "音频.mp3");
        let unknown = json!({"type":"image","mimeType":"image/png","data":"YWI"});
        let Some(Block::Attachment(_, item)) = budget.project(&unknown, &mut pending) else {
            panic!()
        };
        assert_eq!(item["kind"], "file");
        assert_eq!(item["mediaType"], "application/octet-stream");
        let bad = json!({"type":"image","data":"!!!!"});
        for _ in 2..workspace::MAX_IMAGES {
            assert!(matches!(
                budget.project(&bad, &mut pending),
                Some(Block::Text(_))
            ));
        }
        assert!(matches!(
            budget.project(&audio, &mut pending),
            Some(Block::Text(_))
        ));
        assert_eq!(
            filename(&json!("file:///tmp/图.png?name=x#y")),
            Some("图.png")
        );
    }
}
