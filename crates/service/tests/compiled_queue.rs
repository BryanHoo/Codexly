//! pnpm test:acp-host 提供本机编译宿主。旧附件由真实旧仓储生成，迁移、编辑和回收走 SQLite。
use codexly_service::local_catalog::LocalCatalog;
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

async fn session(root: &Path, previous: Option<String>) -> String {
    let catalog = LocalCatalog::at(root).unwrap();
    let directory = root.join("engines/acp");
    let scope = json!({"id":"p","kind":"project","rootPath":root,"runtimeWorkspaceRoots":[root]});
    if previous.is_none() {
        catalog
            .call(
                "project.put",
                json!({"id":"p","name":"项目","path":root,"createdAt":"2026-11-09T00:00:00Z"}),
            )
            .await
            .unwrap();
        catalog.call("task.put",json!({"id":"t","provider":"acp-fixture","projectId":"p","sessionId":null,"cwd":root,"title":"","status":"idle","pinned":false,"archived":false,"updatedAt":0})).await.unwrap();
    }
    let mut child = Command::new(std::env::var_os("CODEXLY_COMPILED_ACP_HOST").unwrap())
        .arg(directory)
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut next = 0;
    let mut request = async |method: &str, mut params: Value| {
        next += 1;
        params["taskId"] = json!("t");
        let mut frame = json!({"id":next,"method":method,"scope":scope,"params":params});
        loop {
            input
                .write_all(format!("{frame}\n").as_bytes())
                .await
                .unwrap();
            loop {
                let msg: Value =
                    serde_json::from_str(&output.next_line().await.unwrap().unwrap()).unwrap();
                if msg["catalogId"].is_u64() {
                    frame = catalog.acp_response(msg).await;
                    break;
                }
                if msg["id"] == next {
                    return msg;
                }
            }
        }
    };
    let listed = request("queue.list", json!({})).await;
    let item = &listed["result"]["data"][0];
    assert_eq!(item["attachments"][0]["name"], "proof.txt", "{listed}");
    let id = item["attachments"][0]["id"].as_str().unwrap().to_owned();
    if let Some(old) = previous {
        assert_eq!(item["text"], "edited");
        assert_eq!(item["status"], "editing");
        assert_ne!(id, old);
        let exported = request("attachment.export", json!({"attachmentId":id})).await;
        let path = Path::new(exported["result"]["path"].as_str().unwrap());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "proof");
        let deleted = request("queue.delete", json!({"queuedSubmissionId":"q"})).await;
        assert_eq!(deleted["result"]["deleted"], true);
        assert_eq!(deleted["result"]["queue"]["data"], json!([]));
        assert_eq!(
            request("attachment.export", json!({"attachmentId":id})).await["error"],
            "ATTACHMENT_NOT_FOUND"
        );
        assert!(!path.try_exists().unwrap());
        let legacy = request("attachment.export", json!({"attachmentId":old})).await;
        assert_eq!(
            std::fs::read_to_string(legacy["result"]["path"].as_str().unwrap()).unwrap(),
            "proof"
        );
    } else {
        let updated=request("queue.update",json!({"queuedSubmissionId":"q","input":{"text":"edited","files":[],"images":[],"skills":[],"textAttachments":[{"name":"proof.txt","text":"proof"}]},"status":"editing"})).await;
        assert!(updated.get("error").is_none(), "{updated}");
    }
    drop(input);
    assert!(child.wait().await.unwrap().success());
    id
}

#[tokio::test]
#[ignore = "由 pnpm test:acp-host 提供编译产物"]
async fn compiled_queue_survives_host_restart() {
    let root = tempfile::tempdir().unwrap();
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let fixture = repo.join("tests/fixtures/legacy-acp");
    let target = root.path().join("engines/acp");
    // 复制旧版生成的队列、正文和引用。每次测试只操作自己的临时目录。
    fn copy_tree(source: &Path, target: &Path) {
        std::fs::create_dir_all(target).unwrap();
        for entry in std::fs::read_dir(source).unwrap() {
            let entry = entry.unwrap();
            let dest = target.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &dest);
            } else {
                std::fs::copy(entry.path(), dest).unwrap();
            }
        }
    }
    copy_tree(&fixture, &target);
    tokio::time::timeout(Duration::from_secs(30), async {
        let old = session(root.path(), None).await;
        session(root.path(), Some(old)).await;
    })
    .await
    .unwrap();
}
