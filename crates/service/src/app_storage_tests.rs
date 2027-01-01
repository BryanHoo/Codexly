use std::{collections::BTreeMap, fs};

use super::app_storage::{
    CustomBackgroundInput, CustomBackgroundMetadata, background_image, initialize_storage,
    list_custom_backgrounds, read_existing_preferences, update_custom_backgrounds,
    update_preferences,
};

fn test_root() -> std::path::PathBuf {
    // 系统时钟精度不足以区分并发用例；独占创建目录，避免测试互相写入或清理。
    // 保留路径所有权，沿用各用例结束时的显式清理，覆盖原有目录内容断言。
    tempfile::Builder::new()
        .prefix("codeagent-app-storage-")
        .tempdir()
        .unwrap()
        .keep()
}

#[tokio::test]
async fn storage_probe_distinguishes_missing_from_empty_preferences() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(read_existing_preferences(root.path()).await.unwrap(), None);
    assert!(fs::read_dir(root.path()).unwrap().next().is_none());
    initialize_storage(root.path(), BTreeMap::new(), Vec::new())
        .await
        .unwrap();
    assert_eq!(
        read_existing_preferences(root.path()).await.unwrap(),
        Some(BTreeMap::new())
    );
}

#[tokio::test]
async fn storage_should_import_legacy_data_only_once() {
    let root = test_root();
    let mut legacy = BTreeMap::new();
    legacy.insert("codeagent.theme-preference".to_owned(), "dark".to_owned());
    let image = CustomBackgroundInput {
        bytes: vec![0x89, b'P', b'N', b'G', 13, 10, 26, 10],
        metadata: CustomBackgroundMetadata {
            created_at: 42,
            id: "background-1".to_owned(),
            media_type: "image/png".to_owned(),
            name: "first.png".to_owned(),
        },
    };

    let initialized = initialize_storage(&root, legacy, vec![image])
        .await
        .unwrap();
    assert!(initialized);
    assert_eq!(
        read_existing_preferences(&root)
            .await
            .unwrap()
            .unwrap()
            .get("codeagent.theme-preference"),
        Some(&"dark".to_owned())
    );
    assert_eq!(
        background_image(&root, "background-1").await.unwrap().1,
        vec![0x89, b'P', b'N', b'G', 13, 10, 26, 10]
    );

    let mut stale = BTreeMap::new();
    stale.insert("codeagent.theme-preference".to_owned(), "light".to_owned());
    let reloaded = initialize_storage(&root, stale, Vec::new()).await.unwrap();
    assert!(!reloaded);
    assert_eq!(
        read_existing_preferences(&root)
            .await
            .unwrap()
            .unwrap()
            .get("codeagent.theme-preference"),
        Some(&"dark".to_owned())
    );

    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn storage_should_update_preferences_and_backgrounds() {
    let root = test_root();
    initialize_storage(&root, BTreeMap::new(), Vec::new())
        .await
        .unwrap();

    update_preferences(
        &root,
        BTreeMap::from([(
            "codeagent.language-preference".to_owned(),
            Some("zh-CN".to_owned()),
        )]),
    )
    .await
    .unwrap();
    update_preferences(
        &root,
        BTreeMap::from([("codeagent.language-preference".to_owned(), None)]),
    )
    .await
    .unwrap();
    update_custom_backgrounds(
        &root,
        &[],
        vec![CustomBackgroundInput {
            bytes: vec![b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'E', b'B', b'P'],
            metadata: CustomBackgroundMetadata {
                created_at: 100,
                id: "background-2".to_owned(),
                media_type: "image/webp".to_owned(),
                name: "second.webp".to_owned(),
            },
        }],
    )
    .await
    .unwrap();

    let backgrounds = list_custom_backgrounds(&root).await.unwrap();
    assert_eq!(backgrounds.len(), 1);
    assert_eq!(backgrounds[0].id, "background-2");
    assert_eq!(backgrounds[0].media_type, "image/webp");

    // 同一批先删除再保存时，索引和实体文件必须同时指向替换版本。
    let png = vec![0x89, b'P', b'N', b'G', 13, 10, 26, 10];
    update_custom_backgrounds(
        &root,
        &["background-2".to_owned()],
        vec![CustomBackgroundInput {
            bytes: png.clone(),
            metadata: CustomBackgroundMetadata {
                created_at: 102,
                id: "background-2".into(),
                media_type: "image/png".into(),
                name: "new.png".into(),
            },
        }],
    )
    .await
    .unwrap();
    assert_eq!(
        background_image(&root, "background-2").await.unwrap().1,
        png
    );

    update_custom_backgrounds(&root, &["background-2".to_owned()], Vec::new())
        .await
        .unwrap();
    assert!(list_custom_backgrounds(&root).await.unwrap().is_empty());

    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn storage_should_reject_untrusted_keys_and_ids() {
    let root = test_root();
    initialize_storage(&root, BTreeMap::new(), Vec::new())
        .await
        .unwrap();

    assert!(
        update_preferences(
            &root,
            BTreeMap::from([("other.theme".to_owned(), Some("dark".to_owned()))]),
        )
        .await
        .is_err()
    );
    assert!(background_image(&root, "../auth.json").await.is_err());

    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn storage_should_replace_existing_files_atomically() {
    let root = test_root();
    fs::create_dir_all(&root).unwrap();
    let target = root.join("app.json");
    fs::write(&target, b"old").unwrap();

    super::atomic_file::write_bytes(&target, b"new".to_vec())
        .await
        .unwrap();

    assert_eq!(fs::read(&target).unwrap(), b"new");
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn storage_should_not_overwrite_unrelated_temporary_files() {
    let root = test_root();
    fs::create_dir_all(&root).unwrap();
    // 模拟此前进程遗留或同目录其他写入者占用的临时路径。
    for id in 1..=128 {
        fs::write(
            root.join(format!(".app-storage-{}-{id}.tmp", std::process::id())),
            b"preserve",
        )
        .unwrap();
    }
    update_preferences(
        &root,
        BTreeMap::from([("codeagent.test".into(), Some("value".into()))]),
    )
    .await
    .unwrap();
    for id in 1..=128 {
        assert_eq!(
            fs::read(root.join(format!(".app-storage-{}-{id}.tmp", std::process::id()))).unwrap(),
            b"preserve"
        );
    }
    fs::remove_dir_all(root).unwrap();
}
