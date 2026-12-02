use super::*;
use crate::domain::sidebar::ListTasksInput;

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
