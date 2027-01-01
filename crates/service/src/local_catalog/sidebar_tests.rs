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
        ("first", "acp-fixture", 200),
        ("second", "acp-fixture", 100),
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
        providers: Some(vec!["acp-fixture".into()]),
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
    // 权限检查后路径变化时，即使旧客户端没提交原值，写事务仍须拒绝旧路径上的操作。
    for op in ["project.rename", "project.remove"] {
        let input = json!({"id":project.id,"name":"新名","permanent":true,"current":current});
        assert!(matches!(
            store.call(op, input).await,
            Err(CatalogError::ProjectRootChanged)
        ));
    }
    let mut expected = before.clone();
    // 项目和会话身份不变，根标识绑定新路径，旧的目录选择不能指向另一个文件夹。
    expected.data[1].roots[0].path = project_path(&new);
    expected.data[1].roots[0].id = crate::project_root::root_id(&project_path(&new));
    assert_ne!(expected.data[1].roots[0].id, project.roots[0].id);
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

#[tokio::test]
async fn sidebar_limits_follow_the_public_contract() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    let project = store
        .add_project(vec![dir.path().to_string_lossy().into_owned()])
        .await
        .unwrap();
    for name in ["x".repeat(201), "😀".repeat(101)] {
        assert!(matches!(
            store
                .call("project.rename", json!({"id":project.id,"name":name}))
                .await,
            Err(CatalogError::InvalidMessage)
        ));
    }
    let name = "😀".repeat(100);
    assert_eq!(
        store
            .call("project.rename", json!({"id":project.id,"name":name}))
            .await
            .unwrap()["name"],
        name
    );
    for limit in [0, 101] {
        let input = ListTasksInput {
            project_id: project.id.clone(),
            limit: Some(limit),
            ..Default::default()
        };
        assert!(matches!(
            store.task_page(input.clone()).await,
            Err(CatalogError::InvalidMessage)
        ));
        assert!(matches!(
            store.task_catalog(input).await,
            Err(CatalogError::InvalidMessage)
        ));
    }
}

#[tokio::test]
async fn bulk_removal_rechecks_archive_and_cutoff_inside_the_write_transaction() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    store.call("task.put",json!({"id":"t","projectId":null,"title":"t","cwd":"/work","provider":"codex","sessionId":"session","updatedAt":100,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
    let remove = json!({"id":"t","hideNativeSession":true,"archivedFilter":{"updatedBefore":"1970-01-01T00:01:40Z"}});
    for archived in [false, true] {
        store
            .call("task.patch", json!({"id":"t","archived":archived}))
            .await
            .unwrap();
        assert_eq!(
            store.call("task.remove", remove.clone()).await.unwrap(),
            false
        );
        assert_eq!(store.owned_task("temporary", "t").await.unwrap()["id"], "t");
    }
    store
        .call("task.patch", json!({"id":"t","updatedAt":99}))
        .await
        .unwrap();
    assert_eq!(store.call("task.remove", remove).await.unwrap(), true);
}

#[tokio::test]
async fn history_navigation_skips_inaccessible_tasks_and_rechecks_after_read() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    store.call("task.put",json!({"id":"t","projectId":null,"title":"t","cwd":"/work","provider":"codex","sessionId":null,"updatedAt":100,"pinned":true,"archived":false,"status":"idle"})).await.unwrap();
    for (project, task) in [("other", "t"), ("temporary", "deleted")] {
        assert!(
            store
                .read_navigable(project, task, async { panic!("不可读取任务内容") })
                .await
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(
        store
            .read_navigable("temporary", "t", async {
                Err::<(), _>("connection failed")
            })
            .await
            .unwrap(),
        Some(Err("connection failed"))
    );
    let read = async {
        store
            .call("task.patch", json!({"id":"t","archived":true}))
            .await
            .unwrap();
        "snapshot"
    };
    assert_eq!(
        store.read_navigable("temporary", "t", read).await.unwrap(),
        None
    );
    assert!(
        store
            .read_navigable("temporary", "t", async {
                panic!("归档不应打开宿主")
            })
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn completed_pages_skip_exhausted_projects_and_require_matching_cursors() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCatalog::at(dir.path()).unwrap();
    let project = store
        .add_project(vec![dir.path().to_string_lossy().into_owned()])
        .await
        .unwrap();
    for i in 0..7 {
        store.call("task.put",json!({"id":i.to_string(),"projectId":if i==0 {None} else {Some(&project.id)},"title":"t","cwd":"/work","provider":"codex","sessionId":null,"updatedAt":i,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
    }
    let mut request = json!({"projectIds":["temporary",project.id]});
    let first = store.completed_tasks(&request).await.unwrap();
    assert_eq!(first["data"].as_array().unwrap().len(), 6);
    assert_eq!(first["data"][0]["id"], "6");
    assert_eq!(first["nextCursor"].get("temporary"), Some(&Value::Null));
    assert!(first["nextCursor"][&project.id].is_string());
    request["cursor"] = first["nextCursor"].clone();
    let last = store.completed_tasks(&request).await.unwrap();
    assert_eq!(last["data"].as_array().unwrap().len(), 1);
    assert_eq!(last["data"][0]["id"], "1");
    assert!(last["nextCursor"].is_null());
    for cursor in [
        json!({"temporary":null}),
        json!({"other":"x","temporary":null}),
    ] {
        request["cursor"] = cursor;
        assert!(matches!(
            store.completed_tasks(&request).await,
            Err(CatalogError::InvalidMessage)
        ));
    }
}
