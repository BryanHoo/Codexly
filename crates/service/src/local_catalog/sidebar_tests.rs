use super::*;
use crate::sidebar::ListTasksInput;

#[tokio::test]
async fn adds_projects_before_the_saved_order() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    let mut paths = Vec::new();
    for name in ["first", "second", "newest"] {
        let path = dir.path().join(name);
        tokio::fs::create_dir(&path).await.unwrap();
        paths.push(path.to_str().unwrap().to_owned());
    }
    let first = store.add_project(vec![paths[0].clone()]).await.unwrap();
    assert_eq!(
        first.roots[0].path,
        project_path(&std::fs::canonicalize(&paths[0]).unwrap())
    );
    let second = store.add_project(vec![paths[1].clone()]).await.unwrap();
    store
        .call("project.reorder", json!({ "ids": [first.id, second.id] }))
        .await
        .unwrap();
    let newest = store.add_project(vec![paths[2].clone()]).await.unwrap();
    let repeated = store.add_project(vec![paths[0].clone()]).await.unwrap();
    assert_eq!(repeated.id, first.id);

    drop(store);
    let reopened = LocalCatalog::at(dir.path()).unwrap();
    let page = reopened.project_page().await.unwrap();
    let ids: Vec<_> = page
        .data
        .iter()
        .map(|project| project.id.as_str())
        .collect();
    assert_eq!(
        ids,
        [newest.id.as_str(), first.id.as_str(), second.id.as_str()]
    );
}

#[tokio::test]
async fn task_pages_filter_agents_before_computing_the_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    for (id, provider, updated_at) in [
        ("other", "codex", 300),
        ("first", "claude", 200),
        ("second", "claude", 100),
    ] {
        store
            .call(
                "task.put",
                json!({"id": id, "projectId": null, "title": id, "cwd": "/work", "provider": provider,
                    "sessionId": id, "updatedAt": updated_at, "pinned": false, "archived": false, "status": "idle"}),
            )
            .await
            .unwrap();
    }
    let input = ListTasksInput {
        project_id: "temporary".into(),
        providers: Some(vec!["claude".into()]),
        limit: Some(1),
        ..Default::default()
    };
    let first = store.task_page(input.clone()).await.unwrap();
    assert_eq!(first.data[0].id, "first");
    assert!(first.next_cursor.is_some());

    let second = store
        .task_page(ListTasksInput {
            cursor: first.next_cursor,
            ..input.clone()
        })
        .await
        .unwrap();
    assert_eq!(second.data[0].id, "second");
    assert!(second.next_cursor.is_none());

    let empty = store
        .task_page(ListTasksInput {
            providers: Some(vec!["acp-antigravity-acp".into()]),
            ..input
        })
        .await
        .unwrap();
    assert!(empty.data.is_empty());
    assert!(empty.next_cursor.is_none());
}
