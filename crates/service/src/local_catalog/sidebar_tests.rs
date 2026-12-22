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

#[tokio::test]
async fn repeated_folder_registration_is_atomic_and_prefers_the_plain_path() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    let folder = dir.path().to_str().unwrap().to_owned();
    let (a, b) = tokio::join!(
        store.add_project(vec![folder.clone()]),
        store.add_project(vec![folder]),
    );
    assert_eq!(a.unwrap().id, b.unwrap().id);

    for (id, path) in [
        ("original", r"D:\work-document"),
        ("empty", r"\\?\D:\work-document"),
    ] {
        store
            .call(
                "project.put",
                json!({"id":id,"path":path,"name":id,"createdAt":"2026-01-01"}),
            )
            .await
            .unwrap();
    }
    let existing = store
        .call(
            "project.register",
            json!({"id":"new","path":r"D:\work-document","name":"new","createdAt":"2026-12-21"}),
        )
        .await
        .unwrap();
    assert_eq!(existing["id"], "original");
    assert_eq!(store.project_page().await.unwrap().data.len(), 3);
}

#[tokio::test]
async fn relink_preserves_identity_and_only_moves_tasks_under_the_missing_root() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    let root = dir.path().canonicalize().unwrap();
    let old = root.join("old");
    let new = root.join("new");
    let other = root.join("old-other");
    for path in [&old, &other] {
        std::fs::create_dir(path).unwrap();
        store
            .add_project(vec![path.to_string_lossy().into_owned()])
            .await
            .unwrap();
    }
    let before = store.project_page().await.unwrap();
    let project = &before.data[1];
    let current = store
        .call("project.read", json!({"id":project.id}))
        .await
        .unwrap();
    assert!(matches!(
        store.relink_project(&current, &other).await,
        Err(CatalogError::ProjectPathInUse)
    ));
    for (id, cwd) in [
        ("a", old.clone()),
        ("b", old.join("sub")),
        ("c", other.clone()),
    ] {
        store.call("task.put",json!({"id":id,"projectId":project.id,"title":id,"cwd":cwd,"provider":"codex","sessionId":id,"updatedAt":1,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
    }
    std::fs::rename(&old, &new).unwrap();
    assert!(store.project_page().await.unwrap().data[1].roots[0].missing);
    assert!(matches!(
        store.relink_project(&current, &other).await,
        Err(CatalogError::ProjectPathInUse)
    ));
    assert_eq!(
        store.owned_task(&project.id, "a").await.unwrap()["cwd"],
        json!(old)
    );
    store
        .call("task.patch", json!({"id":"b","status":"active"}))
        .await
        .unwrap();
    assert!(matches!(
        store.relink_project(&current, &new).await,
        Err(CatalogError::TaskRunning)
    ));
    assert!(store.project_page().await.unwrap().data[1].roots[0].missing);
    assert_eq!(
        store.owned_task(&project.id, "a").await.unwrap()["cwd"],
        json!(old)
    );
    store
        .call("task.patch", json!({"id":"b","status":"idle"}))
        .await
        .unwrap();
    store.relink_project(&current, &new).await.unwrap();
    std::fs::create_dir(&old).unwrap();
    assert!(matches!(
        store.relink_project(&current, &old).await,
        Err(CatalogError::ProjectRootChanged)
    ));
    let mut expected = before.clone();
    expected.data[1].roots[0].path = project_path(&new);
    assert_eq!(store.project_page().await.unwrap(), expected);
    for (id, path) in [("a", new.clone()), ("b", new.join("sub")), ("c", other)] {
        let task = store.owned_task(&project.id, id).await.unwrap();
        assert_eq!(task["sessionId"], id);
        assert_eq!(
            task["cwd"],
            if id == "c" {
                path.to_string_lossy().into_owned()
            } else {
                project_path(&path)
            }
        );
    }
}

#[tokio::test]
async fn removal_hides_history_until_registration_and_permanent_deletion_resets_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_string_lossy().into_owned();
    let store = LocalCatalog::at(dir.path()).unwrap();
    let project = store.add_project(vec![path.clone()]).await.unwrap();
    let id = json!({"id":project.id});
    let task = json!({"id":"chat","projectId":project.id,"title":"history","cwd":path,
        "provider":"codex","sessionId":"session","updatedAt":1,"pinned":true,"archived":false,"status":"active"});
    store.call("task.put", task.clone()).await.unwrap();
    for permanent in [false, true] {
        assert!(matches!(
            store
                .call(
                    "project.remove",
                    json!({"id":project.id,"permanent":permanent})
                )
                .await,
            Err(CatalogError::TaskRunning)
        ));
    }
    store
        .call("task.patch", json!({"id":"chat","status":"idle"}))
        .await
        .unwrap();
    store
        .call("task.patch", json!({"id":"chat","archived":true}))
        .await
        .unwrap();
    store.call("project.remove", id.clone()).await.unwrap();
    assert!(store.project_page().await.unwrap().data.is_empty());
    assert!(
        store
            .call("project.read", id.clone())
            .await
            .unwrap()
            .is_null()
    );
    assert!(
        store
            .call("task.read", task.clone())
            .await
            .unwrap()
            .is_null()
    );
    drop(store);
    let store = LocalCatalog::at(dir.path()).unwrap();
    assert_eq!(
        store.add_project(vec![path.clone()]).await.unwrap().id,
        project.id
    );
    assert_eq!(
        store.call("task.read", task.clone()).await.unwrap()["sessionId"],
        "session"
    );
    store
        .call("project.remove", json!({"id":project.id,"permanent":true}))
        .await
        .unwrap();
    assert_ne!(store.add_project(vec![path]).await.unwrap().id, project.id);
    assert!(store.call("task.read", task).await.unwrap().is_null());
}
