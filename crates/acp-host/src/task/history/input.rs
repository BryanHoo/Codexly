pub(super) mod images;
use super::*;
use agent_client_protocol::v1::schema::{ContentBlock, ImageContent, ResourceLink};
use base64::engine::general_purpose::STANDARD;
use tempfile::TempDir;
use uuid::Uuid;

// 与外部 ACP SDK 的单条消息上限一致，为 JSON-RPC 外层和会话编号留出余量。
const MAX_PROMPT: usize = 32 * 1024 * 1024 - 512 * 1024;

pub(super) struct Input {
    pub blocks: Vec<ContentBlock>,
    pub files: Vec<Value>,
    pub anchor: Option<String>,
    pub retained: Option<TempDir>,
    pub publication: attachments::Publication,
}

pub(super) fn valid_media(input: &Value) -> Option<usize> {
    let images = input["images"].as_array()?;
    let files = input["files"].as_array()?;
    if images.len() > workspace::MAX_IMAGES as usize {
        return None;
    }
    for image in images {
        absolute(&image["path"])?;
        if image.as_object()?.len() != 3
            || !matches!(
                image["detail"].as_str()?,
                "auto" | "low" | "high" | "original"
            )
            || !matches!(
                image["mediaType"].as_str()?,
                "image/png" | "image/jpeg" | "image/webp" | "image/gif"
            )
        {
            return None;
        }
    }
    for file in files {
        absolute(&file["path"])?;
        let name = file["name"].as_str()?;
        let mime = file["mediaType"].as_str()?;
        if file.as_object()?.len() != 3
            || name.is_empty()
            || name.chars().count() > 255
            || name.chars().any(char::is_control)
            || mime.is_empty()
            || mime.len() > 255
            || mime.chars().any(char::is_control)
        {
            return None;
        }
    }
    let mut count = images.len() + files.len();
    if let Some(dirs) = input.get("directories") {
        for entry in dirs.as_array()? {
            let name = entry["name"].as_str()?;
            if entry.as_object()?.len() != 2
                || name.is_empty()
                || name.chars().count() > 255
                || name.chars().any(char::is_control)
                || absolute(&entry["path"])?.len() > 32768
            {
                return None;
            }
            count += 1;
        }
    }
    Some(count)
}

pub(super) fn stage(dir: &Path, task: String, input: &Value) -> Option<Input> {
    let mut pending = attachments::Pending::new(dir, task);
    let mut files = Vec::new();
    let mut blocks = Vec::<ContentBlock>::new();
    let text = input["text"].as_str()?;
    if !text.is_empty() {
        blocks.push(text.into());
    }
    // 两端传入已授权的规范目录。仅链接原路径，不遍历目录，也不把目录内容复制到历史。
    let mut directories = Vec::new();
    if let Some(dirs) = input.get("directories") {
        for entry in dirs.as_array()? {
            let name = entry["name"].as_str()?;
            let path = absolute(&entry["path"])?;
            let real = fs::canonicalize(path).ok()?;
            if !real.is_dir() || project_path(&real) != path {
                return None;
            }
            let uri = reqwest::Url::from_directory_path(&real).ok()?;
            blocks.push(ContentBlock::ResourceLink(ResourceLink::new(
                name,
                uri.as_str(),
            )));
            directories.push(pending.save(
                name,
                "directory",
                "inode/directory",
                path.as_bytes(),
            )?);
        }
    }
    for file in input["textAttachments"].as_array()? {
        let name = file["name"].as_str()?;
        let body = file["text"].as_str()?;
        let mut item = pending.text(name.into(), body)?;
        if let Some(id) = file.get("continuationSourceTaskId") {
            item["continuationSourceTaskId"] = id.clone();
        }
        files.push(item);
        blocks.push(format!("{name}\n{body}").into());
    }
    let mut remaining = MAX_PROMPT.checked_sub(serde_json::to_vec(&blocks).ok()?.len())?;
    let mut budget = workspace::AttachmentBudget::default();
    let before_files = blocks.len();
    let before_refs = files.len();
    // Agent 可能在提交回执后才读取链接。只交出独立副本，失败时临时目录随本次提交撤销。
    let mut retained = None;
    let mut copies = std::collections::HashMap::<_, (u64, usize, usize)>::new();
    for file in input["files"].as_array()? {
        let name = file["name"].as_str()?;
        let mime = file["mediaType"].as_str()?;
        // 同一次提交内重复选择同一文件时保留块顺序与配额，只持久化一份 Agent 副本。
        let source_path = absolute(&file["path"])?;
        let key = (source_path, name, mime);
        if let Some(&(size, file_index, block_index)) = copies.get(&key) {
            budget.add("file", size).ok()?;
            let link: &ContentBlock = blocks.get(block_index)?;
            remaining = remaining.checked_sub(serde_json::to_vec(link).ok()?.len() + 1)?;
            files.push(files.get(file_index)?.clone());
            blocks.push(link.clone());
            continue;
        }
        let (source, size) = attachments::open(
            Path::new(source_path),
            workspace::max_content_bytes("file").ok()?,
        )?;
        if size == 0 {
            return None;
        }
        budget.add("file", size as u64).ok()?;
        if retained.is_none() {
            retained = Some(TempDir::new_in(dir).ok()?);
        }
        let path = retained.as_ref()?.path().join(Uuid::new_v4().to_string());
        let uri = reqwest::Url::from_file_path(&path).ok()?;
        let mut link = ResourceLink::new(name, uri.as_str()).mime_type(mime.to_owned());
        if file.get("continuationSourceTaskId").is_some() {
            link = link
                .description(
                    "来源任务的历史对话。需要上下文时，请按需读取相关回合，以本轮用户消息为准。"
                        .to_owned(),
                )
                .size(size as i64);
        }
        let link = ContentBlock::ResourceLink(link);
        remaining = remaining.checked_sub(serde_json::to_vec(&link).ok()?.len() + 1)?;
        copies.insert(key, (size as u64, files.len(), blocks.len()));
        let mut item = pending.file(source, size, name, mime, Some(&path))?;
        if let Some(id) = file.get("continuationSourceTaskId") {
            item["continuationSourceTaskId"] = id.clone();
        }
        files.push(item);
        blocks.push(link);
    }
    // 普通文件链接先计入传输预算，实际发送仍按文本、图片、文件排序。
    let links = blocks.split_off(before_files);
    let refs = files.split_off(before_refs);
    images::append(
        dir,
        input["images"].as_array()?,
        remaining,
        &mut retained,
        &mut pending,
        &mut files,
        &mut blocks,
    )?;
    blocks.extend(links);
    files.extend(directories);
    files.extend(refs);
    if serde_json::to_vec(&files).ok()?.len() > 512 * 1024 {
        return None;
    }
    // 回放只看到 ACP 内容块，指纹必须使用同样的媒体占位符与实际发送的 URI。
    let anchor = if files.is_empty() {
        None
    } else {
        let mut value = String::new();
        for block in &blocks {
            match block {
                ContentBlock::Text(t) => value.push_str(&t.text),
                ContentBlock::Image(_) => value.push_str("[图片]"),
                ContentBlock::ResourceLink(link) => {
                    value.push_str(&format!("[{}]({})", link.name, link.uri))
                }
                _ => return None,
            }
        }
        if value.len() > TURN {
            return None;
        }
        Some(value)
    };
    Some(Input {
        blocks,
        files,
        anchor,
        retained,
        publication: pending.publish(true)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_only_rechecks_target_before_publication() {
        let root = TempDir::new().unwrap();
        let folder = root.path().join("folder");
        fs::create_dir(&folder).unwrap();
        let path = project_path(&folder.canonicalize().unwrap());
        let input = json!({"text":"","textAttachments":[],"images":[],"files":[],"directories":[{"name":"folder","path":path}]});
        assert_eq!(valid_media(&input), Some(1));
        let staged = stage(root.path(), "t".into(), &input).unwrap();
        assert!(staged.anchor.as_deref().unwrap().ends_with("/folder/)"));
        drop(staged);
        fs::remove_dir(&folder).unwrap();
        fs::write(&folder, b"replaced").unwrap();
        assert!(stage(root.path(), "t".into(), &input).is_none());
        assert!(!root.path().join("content-attachments").exists());
    }

    #[test]
    fn repeated_file_reuses_the_same_private_link_and_rolls_back() {
        let root = TempDir::new().unwrap();
        let path = root.path().join("original");
        fs::write(&path, b"hello").unwrap();
        let file = json!({"name":"a.txt","path":path,"mediaType":"text/plain"});
        let input = json!({"text":"","textAttachments":[],"images":[],"files":[file,file]});
        let staged = stage(root.path(), "t".into(), &input).unwrap();
        assert_eq!(staged.files[0], staged.files[1]);
        let blocks = serde_json::to_value(&staged.blocks).unwrap();
        assert_eq!(blocks[0], blocks[1]);
        assert_ne!(
            blocks[0]["uri"],
            reqwest::Url::from_file_path(&path).unwrap().as_str()
        );
        assert_eq!(
            fs::read_dir(staged.retained.as_ref().unwrap().path())
                .unwrap()
                .count(),
            1
        );
        drop(staged);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn invalid_media_never_publishes_partial_attachments() {
        let root = TempDir::new().unwrap();
        let path = root.path().join("source");
        let mut input = json!({"text":"","textAttachments":[{"name":"a","text":"before"}],"images":[{"path":path,"detail":"auto","mediaType":"image/png"}],"files":[]});
        let rejected = |input: &Value| {
            assert!(stage(root.path(), "t".into(), input).is_none());
            assert!(!root.path().join("content-attachments").exists());
        };
        fs::write(&path, b"GIF89a").unwrap();
        rejected(&input);
        let file = File::create(&path).unwrap();
        file.set_len(MAX_PROMPT as u64).unwrap();
        drop(file);
        rejected(&input);
        input["images"] = json!([]);
        input["files"] = json!([{"path":path,"name":"one","mediaType":"application/octet-stream"},{"path":root.path(),"name":"two","mediaType":"application/octet-stream"}]);
        fs::write(&path, b"file").unwrap();
        rejected(&input);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            let link = root.path().join("link");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            input["files"].as_array_mut().unwrap().pop();
            input["files"][0]["path"] = json!(link);
            rejected(&input);
        }
    }
}
