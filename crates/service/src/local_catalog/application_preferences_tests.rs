use super::*;

fn baseline() -> Value {
    let source: Value = serde_json::from_str(include_str!(
        "../../../../packages/protocol/src/application-preferences-sql.json"
    ))
    .unwrap();
    source["defaults"].clone()
}

#[test]
fn application_preferences_should_merge_cross_connection_patches_and_preserve_null() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    assert!(
        store
            .execute("app.preferences.read", &json!({}))
            .unwrap()
            .is_null()
    );
    let gate = Arc::new(std::sync::Barrier::new(2));
    let workers: Vec<_> = [
        json!({"taskTitlePrompt":"标题","globalInstructions":"  回复使用中文。\n"}),
        json!({"followUpBehavior":"steer"}),
    ]
    .into_iter()
    .map(|changes| {
        let path = dir.path().join(crate::app_data_migration::DATABASE);
        let gate = Arc::clone(&gate);
        std::thread::spawn(move || {
            let mut db = Connection::open(path).unwrap();
            db.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
            gate.wait();
            operations::execute(
                &mut db,
                "app.preferences.patch",
                &json!({"baseline":baseline(),"changes":changes}),
            )
            .unwrap()
        })
    })
    .collect();
    for worker in workers {
        worker.join().unwrap();
    }
    drop(store);
    let store = LocalCatalog::at(dir.path()).unwrap();
    let actual = store.execute("app.preferences.read", &json!({})).unwrap();
    assert_eq!(actual["globalInstructions"], "  回复使用中文。\n");
    assert_eq!(actual["taskTitlePrompt"], "标题");
    assert_eq!(actual["followUpBehavior"], "steer");
    assert!(actual["defaultModel"].is_null());
    let actual=store.execute("app.preferences.patch",&json!({"baseline":baseline(),"changes":{"defaultAgent":"acp-fixture","defaultModel":"raw/model"}})).unwrap();
    assert_eq!(actual["taskTitlePrompt"], "标题");
    assert_eq!(actual["defaultModel"], "raw/model");
}

#[test]
fn application_preferences_should_reject_invalid_patches_without_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    for changes in [
        json!({}),
        json!({"model":"x"}),
        json!({"defaultModel":null}),
        json!({"defaultAgent":"codex"}),
        json!({"pet":{"enabled":true,"selectedPetId":null}}),
        json!({"taskTitlePrompt":"长".repeat(4001)}),
    ] {
        assert!(
            store
                .execute(
                    "app.preferences.patch",
                    &json!({"baseline":baseline(),"changes":changes})
                )
                .is_err()
        );
    }
    assert!(
        store
            .execute("app.preferences.read", &json!({}))
            .unwrap()
            .is_null()
    );
}

#[test]
fn application_preferences_should_fail_on_damaged_snapshot_without_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    store
        .execute(
            "app.preferences.patch",
            &json!({"baseline":baseline(),"changes":{"taskTitlePrompt":"标题"}}),
        )
        .unwrap();
    let db = Connection::open(dir.path().join(crate::app_data_migration::DATABASE)).unwrap();
    db.execute(
        "UPDATE acp_application_preferences SET settings_json='{}' WHERE id=1",
        [],
    )
    .unwrap();
    assert!(store.execute("app.preferences.read", &json!({})).is_err());
    assert!(
        store
            .execute(
                "app.preferences.patch",
                &json!({"baseline":baseline(),"changes":{"taskTitlePrompt":"不能覆盖"}})
            )
            .is_err()
    );
    assert_eq!(
        db.query_row(
            "SELECT settings_json FROM acp_application_preferences",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "{}"
    );
}

#[tokio::test]
async fn unsupported_default_does_not_block_settings_or_redirect_generation() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    let mut prefs = baseline();
    prefs["defaultAgent"] = json!("unsupported");
    prefs["defaultModel"] = json!("old-model");
    prefs["taskTitlePrompt"] = json!("标题");
    prefs["promptOptimizationEnabled"] = json!(true);
    let invalid = json!({"defaultAgent":"unsupported","defaultModel":null});
    assert!(store.patch_preferences(invalid).await.is_err());
    std::fs::write(
        dir.path().join("agent-settings.json"),
        json!({"version":1,"global":prefs}).to_string(),
    )
    .unwrap();
    let settings = store.preferences().await.unwrap();
    assert_eq!(settings["taskTitlePrompt"], "标题");
    assert_eq!(settings["defaultAgent"], baseline()["defaultAgent"]);
    assert!(settings["defaultModel"].is_null());
    for purpose in ["title", "commit", "optimize"] {
        assert!(!crate::generation::enabled(&settings, purpose).unwrap());
    }
    let db = Connection::open(&store.path).unwrap();
    db.execute(
        "INSERT INTO acp_application_preferences VALUES(1,?)",
        [prefs.to_string()],
    )
    .unwrap();
    assert_eq!(store.preferences().await.unwrap(), settings);
    let saved = store
        .patch_preferences(
            json!({"defaultAgent":"acp-example","defaultModel":null,"autoTaskTitleEnabled":true}),
        )
        .await
        .unwrap();
    assert_eq!(saved["defaultAgent"], "acp-example");
    assert_eq!(saved["taskTitlePrompt"], "标题");
    assert_eq!(saved["autoTaskTitleEnabled"], true);
}
