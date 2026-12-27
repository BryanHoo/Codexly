use super::{AttachmentBudget, InlineTextBudget, MAX_ATTACHMENT_REFS, WorkspaceError};
use serde_json::{Value, json};
use std::path::Path;
use tokio::io::AsyncReadExt;

/// 先检查原始引用总数，队列保留项和历史导出项也占用名额。ACP 当前只接受空技能数组。
pub fn valid_prompt(text: &str, attachments: &[Value], skills: &[Value]) -> bool {
    skills.is_empty()
        && (!text.trim().is_empty() || !attachments.is_empty())
        && text.encode_utf16().take(100_001).count() <= 100_000
        && attachments.len() <= MAX_ATTACHMENT_REFS
}

/// 仅接收已按项目、任务授权的本地副本。目录引用还需核对真实路径，避免链接绕过根目录限制。
pub async fn provider_input(
    text: &str,
    attachments: &[Value],
    roots: &[std::path::PathBuf],
) -> Result<Value, WorkspaceError> {
    let mut files = Vec::new();
    let mut images = Vec::new();
    let mut texts = Vec::new();
    let mut directories = Vec::new();
    let mut inline = InlineTextBudget::new(text);
    let mut budget = AttachmentBudget::default();
    for item in attachments {
        let path = Path::new(item["id"].as_str().ok_or(WorkspaceError::InvalidPath)?);
        let kind = item["kind"].as_str().ok_or(WorkspaceError::InvalidPath)?;
        let size = item["size"].as_u64().ok_or(WorkspaceError::InvalidPath)?;
        if !path.is_absolute() {
            return Err(WorkspaceError::InvalidPath);
        }
        // 历史附件在授权上传之后才被导出，组装时按最终集合复核总额度。
        budget.add(kind, size)?;
        match kind {
            "directory" => {
                let mut target = String::new();
                tokio::fs::File::open(path).await?.take(32769).read_to_string(&mut target).await?;
                if target.len() > 32768 || target.len() as u64 != size || !Path::new(&target).is_absolute() {
                    return Err(WorkspaceError::InvalidPath);
                }
                let target = tokio::fs::canonicalize(target).await?;
                if !super::allowed_in(roots, &target).await || !tokio::fs::metadata(&target).await?.is_dir() {
                    return Err(WorkspaceError::InvalidPath);
                }
                directories.push(json!({"path":crate::local_catalog::project_path(&target),"name":item["name"]}));
            }
            "image" => images.push(json!({"path":path,"mediaType":item["mediaType"],"detail":item["detail"].as_str().unwrap_or("auto")})),
            "text" | "file" => {
                let name = item["name"].as_str().ok_or(WorkspaceError::InvalidPath)?;
                if kind == "text" && let Some(content) = inline.read(path, name, size).await? {
                    texts.push(json!({"name":name,"text":content}));
                } else {
                    files.push(json!({"name":name,"mediaType":item["mediaType"],"path":path}));
                }
            }
            _ => return Err(WorkspaceError::InvalidPath),
        }
    }
    let mut result =
        json!({"text":text,"skills":[],"files":files,"images":images,"textAttachments":texts});
    if !directories.is_empty() {
        result["directories"] = json!(directories);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn directory_references_must_resolve_under_an_authorized_root() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let reference = dir.path().join("directory");
        let target = other.path().to_str().unwrap();
        tokio::fs::write(&reference, target).await.unwrap();
        let attachments =
            [json!({"id":reference,"name":"dir","kind":"directory","size":target.len()})];
        assert!(matches!(
            provider_input("", &attachments, &[dir.path().into()]).await,
            Err(WorkspaceError::InvalidPath)
        ));
        let authorized = provider_input("", &attachments, &[other.path().into()])
            .await
            .unwrap();
        assert_eq!(
            authorized["directories"][0]["path"],
            crate::local_catalog::project_path(&other.path().canonicalize().unwrap())
        );
    }

    #[test]
    fn prompt_limits_include_surrogate_pairs_and_retained_references() {
        let text = "😀".repeat(50_000);
        assert!(valid_prompt(&text, &[], &[]));
        assert!(!valid_prompt(&(text + "a"), &[], &[]));
        assert!(!valid_prompt("  ", &[], &[]));
        let refs = vec![Value::Null; MAX_ATTACHMENT_REFS + 1];
        assert!(!valid_prompt("", &refs, &[]));
        assert!(valid_prompt("", &refs[1..], &[]));
        assert!(!valid_prompt("a", &[], &[json!({"id":"x"})]));
    }
}
