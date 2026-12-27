use super::error::AppError;
use crate::domain::conversation::AgentPromptInput;
use codexly_service::workspace;
use serde_json::Value;
use std::path::Path;

/// 上传引用复用应用授权器；历史引用单独交由 ACP 宿主按任务读取，不能作为本机路径使用。
pub(super) async fn prepare(
    directory: &Path,
    project: &str,
    task: &str,
    value: Value,
) -> Result<(AgentPromptInput, Vec<String>), AppError> {
    let mut input: AgentPromptInput =
        serde_json::from_value(value).map_err(|_| AppError::FilesystemRequestFailed)?;
    if !workspace::valid_prompt(&input.text, &input.attachments, &input.skills) {
        return Err(AppError::FilesystemRequestFailed);
    }
    let mut references = Vec::new();
    let mut uploads = Vec::new();
    for attachment in std::mem::take(&mut input.attachments) {
        let id = attachment["id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 32768)
            .ok_or(AppError::FilesystemRequestFailed)?;
        if Path::new(id).is_absolute() {
            uploads.push(attachment);
        } else {
            references.push(id.to_owned());
        }
    }
    input.attachments = uploads;
    super::attachment_commands::resolve_prompt_attachments(directory, project, task, &mut input)
        .await?;
    Ok((input, references))
}

pub(super) async fn provider_input(input: AgentPromptInput) -> Result<Value, AppError> {
    workspace::provider_input(&input.text, &input.attachments, &[])
        .await
        .map_err(|_| AppError::FilesystemRequestFailed)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[tokio::test]
    async fn large_recording_is_sent_as_an_authorized_file_without_reading_audio() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("attachments/p");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("recording.webm");
        let size = 50 * 1024 * 1024 + 1;
        std::fs::File::create(&file).unwrap().set_len(size).unwrap();
        let mut prompt = json!({"text":"","skills":[],"attachments":[{
            "id":file,"kind":"file","name":"recording.webm","size":size,"mediaType":"audio/webm"
        }]});
        let (input, _) = super::prepare(root.path(), "p", "task", prompt.clone())
            .await
            .unwrap();
        let payload = super::provider_input(input).await.unwrap();
        assert_eq!(payload["files"][0]["name"], "recording.webm");
        assert_eq!(
            payload["files"][0]["path"],
            file.canonicalize().unwrap().to_str().unwrap()
        );
        prompt["attachments"][0]["size"] = json!(size - 1);
        assert!(
            super::prepare(root.path(), "p", "task", prompt)
                .await
                .is_err()
        );
    }
    #[tokio::test]
    async fn dropped_directory_preserves_original_path_and_project_ownership() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("folder.png");
        tokio::fs::create_dir(&folder).await.unwrap();
        let uploaded = crate::infrastructure::workspace::import_attachment(
            root.path(),
            "p",
            "auto",
            folder.to_str().unwrap(),
        )
        .await
        .unwrap();
        let attachment = serde_json::to_value(uploaded).unwrap()["attachment"].clone();
        let input = json!({"text":"","attachments":[attachment],"skills":[]});
        assert!(
            super::prepare(root.path(), "other", "t", input.clone())
                .await
                .is_err()
        );
        let (input, refs) = super::prepare(root.path(), "p", "t", input).await.unwrap();
        assert!(refs.is_empty());
        let value = super::provider_input(input).await.unwrap();
        assert_eq!(
            value["directories"][0]["path"],
            crate::infrastructure::local_catalog::project_path(&folder.canonicalize().unwrap())
        );
        assert_eq!(value["files"], json!([]));
    }

    #[tokio::test]
    async fn authorized_upload_should_preserve_text_and_reject_other_projects() {
        let root = tempfile::tempdir().unwrap();
        let uploaded = crate::infrastructure::workspace::store_attachment(
            root.path(),
            "p",
            "text",
            "a.txt",
            b"proof",
        )
        .await
        .unwrap();
        let attachment = serde_json::to_value(uploaded).unwrap()["attachment"].clone();
        let input = json!({"text":"question","attachments":[attachment],"skills":[]});
        assert!(
            super::prepare(root.path(), "other", "t", input.clone())
                .await
                .is_err()
        );
        let (input, refs) = super::prepare(root.path(), "p", "t", input).await.unwrap();
        assert!(refs.is_empty());
        let value = super::provider_input(input).await.unwrap();
        assert_eq!(value["textAttachments"][0]["text"], "proof");
    }
}
