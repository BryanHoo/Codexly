use crate::local_catalog::CatalogError;
use crate::{
    local_catalog::{LocalCatalog, sidebar::map_task},
    search::{SearchOccurrencesPage, TaskSearchInput, TaskSearchPage, TaskSearchResult},
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::{collections::BTreeSet, future::Future};

fn invalid() -> CatalogError {
    CatalogError::InvalidMessage
}

pub fn validate_query(query: &str, cursor: Option<&str>) -> Result<(), CatalogError> {
    if query.trim().is_empty()
        || query.encode_utf16().take(1025).count() > 1024
        || cursor.is_some_and(|s| s.is_empty() || s.encode_utf16().take(8193).count() > 8192)
    {
        return Err(invalid());
    }
    Ok(())
}

/// 标题和历史共用目录游标，历史正文最多四路并发。
pub async fn search<F, R, V>(
    catalog: &LocalCatalog,
    input: TaskSearchInput,
    visible: impl Fn(Value) -> V,
    occurrences: F,
) -> Result<TaskSearchPage, CatalogError>
where
    V: Future<Output = Option<Value>>,
    F: Fn(Value, String) -> R,
    R: Future<Output = Result<SearchOccurrencesPage, CatalogError>>,
{
    let mut current = input;
    let mut unavailable = BTreeSet::new();
    loop {
        let mut page =
            search_page(catalog, &current, &visible, &occurrences, &mut unavailable).await?;
        if !page.data.is_empty() || page.next_cursor.is_none() {
            page.unavailable_engines =
                (!unavailable.is_empty()).then(|| unavailable.into_iter().collect());
            return Ok(page);
        }
        // 候选页没有命中时继续读取，较新 Agent 的故障不能遮挡较早的健康命中。
        if page.next_cursor == current.cursor {
            return Err(invalid());
        }
        current.cursor = page.next_cursor;
    }
}

async fn search_page<F, R, V>(
    catalog: &LocalCatalog,
    input: &TaskSearchInput,
    visible: impl Fn(Value) -> V,
    occurrences: F,
    unavailable: &mut BTreeSet<String>,
) -> Result<TaskSearchPage, CatalogError>
where
    V: Future<Output = Option<Value>>,
    F: Fn(Value, String) -> R,
    R: Future<Output = Result<SearchOccurrencesPage, CatalogError>>,
{
    let query = input.query.trim();
    let kind = input.kind.as_deref().unwrap_or("history");
    let engines = input.engines.as_deref();
    validate_query(&input.query, input.cursor.as_deref())?;
    if !matches!(kind, "tasks" | "history") {
        return Err(invalid());
    }
    let mut params = json!({"archived":input.archived,"limit":if kind == "tasks" {30}else{10}});
    if let Some(engines) = engines {
        let providers: Vec<_> = engines.split(',').collect();
        if engines.len() > 4096
            || providers.len() > 256
            || !providers.iter().all(|id| crate::valid_agent_engine(id))
        {
            return Err(invalid());
        }
        params["providers"] = json!(providers);
    }
    if kind == "tasks" {
        params["searchTerm"] = json!(query);
    }
    if let Some(cursor) = &input.cursor {
        let cursor: Value = serde_json::from_str(cursor).map_err(|_| invalid())?;
        if cursor["version"] != 1
            || cursor["query"] != input.query
            || cursor["kind"] != kind
            || cursor["archived"] != input.archived
            || cursor["engines"] != json!(engines)
            || !cursor["catalog"].is_string()
        {
            return Err(invalid());
        }
        params["cursor"] = cursor["catalog"].clone();
    }
    let page = catalog.call("task.list", params).await?;
    let tasks = page["data"].as_array().ok_or_else(invalid)?;
    let mut reads = stream::iter(tasks.iter().cloned())
        .map(|task| {
            let occurrences = &occurrences;
            let visible = &visible;
            async move {
                // 未授权的任务不参与标题命中、历史检索或引擎故障统计。
                let Some(task) = visible(task).await else {
                    return Ok(None);
                };
                let Some(engine) = task["provider"]
                    .as_str()
                    .filter(|id| crate::valid_agent_engine(id))
                else {
                    return Ok(None);
                };
                let metadata = map_task(&task).map_err(|_| engine.to_owned())?;
                if kind == "tasks" {
                    return Ok(Some(TaskSearchResult {
                        task: metadata,
                        snippet: String::new(),
                        occurrence: None,
                    }));
                }
                let engine = engine.to_owned();
                let page = occurrences(task, query.to_owned())
                    .await
                    .map_err(|_| engine)?;
                Ok(page.data.into_iter().next().map(|hit| TaskSearchResult {
                    task: metadata,
                    snippet: hit.snippet.clone(),
                    occurrence: Some(hit),
                }))
            }
        })
        .buffered(4);
    let mut data = Vec::new();
    // 命令取消会终止整个 Future。单条任务的错误只记入对应 Agent。
    while let Some(result) = reads.next().await {
        match result {
            Ok(Some(hit)) => data.push(hit),
            Ok(None) => {}
            Err(engine) => {
                unavailable.insert(engine);
            }
        }
    }
    Ok(TaskSearchPage {
        data,
        unavailable_engines: None,
        next_cursor: page["nextCursor"].as_str().map(|cursor| json!({"version":1,"query":input.query,"kind":kind,"archived":input.archived,"engines":engines,"catalog":cursor}).to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(kind: &str, engines: Option<&str>) -> TaskSearchInput {
        TaskSearchInput {
            query: "搜索".into(),
            kind: Some(kind.into()),
            engines: engines.map(str::to_owned),
            archived: false,
            cursor: None,
        }
    }

    async fn populate(catalog: &LocalCatalog) {
        for (id, provider, time) in [
            ("codex-new", "codex", 3),
            ("acp-fixture", "acp-fixture", 2),
            ("codex-old", "codex", 1),
            ("custom", "acp-custom", 0),
        ] {
            catalog.call("task.put", json!({"id":id,"provider":provider,"updatedAt":time,"projectId":null,"title":"搜索本地标题","cwd":"/tmp","sessionId":id,"pinned":true,"archived":false,"status":"idle"})).await.unwrap();
        }
    }

    #[tokio::test]
    async fn titles_should_follow_selected_engines_without_runtime_calls() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        populate(&catalog).await;
        let page = search(
            &catalog,
            input("tasks", Some("acp-fixture")),
            |task| std::future::ready(Some(task)),
            |_, _| async { panic!("title search must not call a runtime") },
        )
        .await
        .unwrap();
        assert_eq!(
            page.data
                .iter()
                .map(|hit| hit.task.id.as_str())
                .collect::<Vec<_>>(),
            ["acp-fixture"]
        );
        let selected = search(
            &catalog,
            input("tasks", Some("acp-codefree-o,acp-custom,acp-fixture")),
            |task| std::future::ready(Some(task)),
            |_, _| async { panic!("title search must not call a runtime") },
        )
        .await
        .unwrap();
        assert_eq!(
            selected
                .data
                .iter()
                .map(|hit| hit.task.id.as_str())
                .collect::<Vec<_>>(),
            ["acp-fixture", "custom"]
        );
        let both = search(
            &catalog,
            input("tasks", None),
            |task| std::future::ready(Some(task)),
            |_, _| async { panic!("title search must not call a runtime") },
        )
        .await
        .unwrap();
        assert_eq!(
            both.data
                .iter()
                .map(|hit| hit.task.id.as_str())
                .collect::<Vec<_>>(),
            ["codex-new", "acp-fixture", "codex-old", "custom"]
        );
    }

    #[tokio::test]
    async fn history_should_preserve_healthy_engine_hits_and_report_partial_failures() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        populate(&catalog).await;
        let page = search(&catalog, input("history", None), |task| std::future::ready(Some(task)), |task, _| async move {
            if task["provider"] == "codex" { return Err(CatalogError::StateUnavailable); }
            Ok(serde_json::from_value(json!({"data":[{"itemId":"message","turnId":"turn","turnCursor":"anchor","snippet":"搜索","snippetMatchRange":{"start":0,"end":2}}],"nextCursor":null})).unwrap())
        }).await.unwrap();
        assert_eq!(page.data[0].task.id, "acp-fixture");
        assert_eq!(page.unavailable_engines, Some(vec!["codex".into()]));
    }

    #[tokio::test]
    async fn cursor_should_be_bound_to_engines_and_search_should_skip_empty_candidate_pages() {
        let root = tempfile::tempdir().unwrap();
        let catalog = LocalCatalog::at(root.path()).unwrap();
        for n in 0..11 {
            catalog.call("task.put", json!({"id":format!("task-{n}"),"provider":"acp-fixture","updatedAt":n,"projectId":null,"title":"搜索","cwd":"/tmp","sessionId":null,"pinned":false,"archived":false,"status":"idle"})).await.unwrap();
        }
        let empty = |_, _| async {
            Ok(SearchOccurrencesPage {
                data: vec![],
                next_cursor: None,
            })
        };
        let hit = || {
            serde_json::from_value::<SearchOccurrencesPage>(json!({"data":[{"itemId":"message","turnId":"turn","turnCursor":"anchor","snippet":"搜索","snippetMatchRange":{"start":0,"end":2}}],"nextCursor":null})).unwrap()
        };
        let page = search(
            &catalog,
            input("history", Some("acp-fixture")),
            |task| std::future::ready(Some(task)),
            |task, _| async move {
                if task["id"] == "task-0" {
                    Ok(hit())
                } else {
                    empty(task, String::new()).await
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(page.data[0].task.id, "task-0");
        assert!(page.next_cursor.is_none());
        let first = search(
            &catalog,
            input("history", Some("acp-fixture")),
            |task| std::future::ready(Some(task)),
            |_, _| async { Ok(hit()) },
        )
        .await
        .unwrap();
        assert!(first.next_cursor.is_some());
        let mut next = input("history", Some("codex"));
        next.cursor = first.next_cursor;
        assert!(
            search(&catalog, next, |task| std::future::ready(Some(task)), empty)
                .await
                .is_err()
        );
        for invalid in ["", "unknown", "acp-fixture,"] {
            assert!(
                search(
                    &catalog,
                    input("history", Some(invalid)),
                    |task| std::future::ready(Some(task)),
                    empty
                )
                .await
                .is_err()
            );
        }
    }
}
