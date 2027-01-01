use std::{fs, time::SystemTime};

use super::{MAX_FILE_BYTES, import_attachment, store_attachment, validate_attachment};

#[tokio::test]
async fn streamed_uploads_preserve_split_headers_and_release_failed_files() {
    use futures_util::stream;
    let root = tempfile::tempdir().unwrap();
    let send = |kind, name, chunks: Vec<Result<&'static [u8], ()>>| {
        super::store_upload(root.path(), "p", kind, name, stream::iter(chunks))
    };
    let png = b"\x89PNG\r\n\x1a\ncontent";
    let (response, dir) = send("image", "a.png", vec![Ok(&png[..3]), Ok(&png[3..])])
        .await
        .unwrap();
    assert_eq!(response.attachment.media_type, "image/png");
    assert_eq!(fs::read(&response.attachment.id).unwrap(), png);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    drop(dir);
    let text = "中文".as_bytes();
    let (response, dir) = send("text", "a.txt", vec![Ok(&text[..1]), Ok(&text[1..])])
        .await
        .unwrap();
    assert_eq!(fs::read(&response.attachment.id).unwrap(), text);
    drop(dir);
    assert!(send("text", "a.txt", vec![Ok(&text[..1])]).await.is_err());
    assert!(send("file", "a.bin", vec![Ok(png), Err(())]).await.is_err());
    assert!(send("image", "a.png", vec![Ok(text)]).await.is_err());
    assert_eq!(
        fs::read_dir(root.path().join("attachments/p"))
            .unwrap()
            .count(),
        0
    );
}

#[test]
fn paste_budget_counts_utf8_names_and_preserves_remaining_space() {
    let mut budget = super::InlineTextBudget::new("问");
    assert!(budget.reserve("a", 1024 * 1024 - 10));
    assert!(!budget.reserve("文", 4));
    assert!(budget.reserve("文", 3));
    assert!(!budget.reserve("a", 1));
}

#[test]
fn linked_audio_uses_the_file_budget() {
    let bytes = vec![0; 50 * 1024 * 1024 + 1];
    assert_eq!(
        super::validate_content("file", "recording.wav", &bytes).unwrap(),
        "file"
    );
}

#[tokio::test]
async fn oversized_host_file_should_report_the_attachment_limit() {
    let unique = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("codeagent-oversized-attachment-{unique}"));
    fs::create_dir_all(&root).unwrap();
    let source = root.join("archive.zip");
    fs::File::create(&source)
        .unwrap()
        .set_len((MAX_FILE_BYTES + 1) as u64)
        .unwrap();

    let error = import_attachment(&root, "project-a", "file", source.to_str().unwrap())
        .await
        .expect_err("oversized files should be rejected before reading");

    assert_eq!(error.code(), "ATTACHMENT_TOO_LARGE");
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn attachment_cache_should_validate_project_scope_and_image_content() {
    let unique = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("codeagent-attachments-{unique}"));
    let png = b"\x89PNG\r\n\x1a\ncontent";
    let response = store_attachment(&root, "project-a", "image", "test.png", png)
        .await
        .unwrap();
    assert_eq!(response.attachment.media_type, "image/png");
    assert!(
        validate_attachment(&root, "project-a", &response.attachment.id)
            .await
            .is_ok()
    );
    assert!(
        validate_attachment(&root, "project-b", &response.attachment.id)
            .await
            .is_err()
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn replaced_attachment_directory_cannot_authorize_another_project() {
    let root = tempfile::tempdir().unwrap();
    let original = store_attachment(root.path(), "a", "text", "a.txt", b"keep")
        .await
        .unwrap();
    let attachments = root.path().join("attachments");
    std::os::unix::fs::symlink(attachments.join("a"), attachments.join("b")).unwrap();
    let file = original.attachment.id;
    assert!(validate_attachment(root.path(), "b", &file).await.is_err());
    assert!(
        store_attachment(root.path(), "b", "text", "b.txt", b"test")
            .await
            .is_err()
    );
    assert!(
        super::store_upload(
            root.path(),
            "b",
            "text",
            "b.txt",
            futures_util::stream::iter([Ok::<_, ()>(b"test")])
        )
        .await
        .is_err()
    );
    assert_eq!(fs::read(file).unwrap(), b"keep");
    assert_eq!(fs::read_dir(attachments.join("a")).unwrap().count(), 1);
}
