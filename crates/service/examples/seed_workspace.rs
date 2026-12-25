//! 仅供 Playwright 和开发回放初始化独立临时库，不向发行程序添加数据注入入口。
use codexly_service::{app_data_migration::DATABASE, local_catalog::LocalCatalog};
use serde_json::json;
use std::{env, path::PathBuf, time::SystemTime};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let [mode, data, workspace]: [String; 3] =
        env::args().skip(1).collect::<Vec<_>>().try_into().unwrap();
    let data = PathBuf::from(data);
    assert!(data.is_dir() && !data.join(DATABASE).try_exists().unwrap());
    let (id, name, created) = match mode.as_str() {
        "e2e" => ("codexly", "Codexly", "2026-07-23T00:00:00.000Z"),
        "replay" => ("replay", "Replay", "2026-01-01T00:00:00.000Z"),
        _ => panic!("未知的夹具类型"),
    };
    let catalog = LocalCatalog::at(&data).unwrap();
    catalog
        .call(
            "project.put",
            json!({
                "id":id,"name":name,"path":workspace,"createdAt":created
            }),
        )
        .await
        .unwrap();
    if mode == "e2e" {
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap();
        catalog
            .call(
                "task.put",
                json!({
                    "id":"task-realtime", "projectId":id, "title":"ACP 历史任务",
                    "cwd":workspace, "provider":"codex", "sessionId":"fixture-existing",
                    "updatedAt":now.as_secs(), "pinned":false, "archived":false, "status":"idle"
                }),
            )
            .await
            .unwrap();
    }
}
