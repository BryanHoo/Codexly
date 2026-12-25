use super::*;
use codexly_service::generation;
use uuid::Uuid;

pub(crate) struct Title {
    project: String,
    cwd: PathBuf,
    id: String,
    engine: String,
    text: String,
}

impl Title {
    pub(super) async fn prepare(
        host: &Host,
        scope: &Value,
        task: &Value,
        input: &Value,
    ) -> Option<Self> {
        let id = task["id"].as_str()?;
        // 仅保留有界正文或附件名。附件内容、路径和历史消息不能进入辅助会话。
        let text = input["text"].as_str()?.trim();
        let source = if text.is_empty() {
            input["files"]
                .as_array()?
                .iter()
                .chain(input["textAttachments"].as_array()?)
                .filter_map(|f| f["name"].as_str())
                .map(str::trim)
                .find(|s| !s.is_empty())
                .or_else(|| (!input["images"].as_array()?.is_empty()).then_some("图片任务"))?
        } else {
            text
        };
        let text: String = source.chars().take(1024).collect();
        if task["preview"].is_null() {
            host.call(
                "task.preview",
                json!({"id":id,"preview":text.lines().next()?}),
            )
            .await;
        }
        Some(Self {
            project: scope["id"].as_str()?.to_owned(),
            cwd: PathBuf::from(task["cwd"].as_str()?),
            id: id.to_owned(),
            engine: task["provider"].as_str()?.to_owned(),
            text,
        })
    }

    pub(crate) async fn run(self, host: &Host) -> Option<()> {
        let prefs = host.agents.application_preferences(host).await?;
        if !generation::enabled(&prefs, "title").ok()? {
            return None;
        }
        let token = Uuid::new_v4().to_string();
        let project = self.project.as_str();
        let (scope, params) =
            generation::prepare(project, &self.cwd, "title", &self.text, prefs).ok()?;
        let claim = json!({"id":self.id,"engine":self.engine,"token":token,"projectId":(project!="temporary").then_some(project)});
        if host.call("acp.title.claim", claim).await? != true {
            return None;
        }
        // 领取后即使模型失败也要结清。改名、归档、删除会在同一目录事务中撤销写入权。
        let title = host
            .agents
            .generate(host, &scope, &params, CancellationToken::new())
            .await
            .ok();
        let stored = host
            .call(
                "acp.title.finish",
                json!({"id":self.id,"token":token,"title":title}),
            )
            .await?;
        host.send(json!({"projectId":project,"event":{"provider":self.engine,"type":"task.metadata_changed","taskId":self.id,"payload":{"title":stored.as_str()?}}})).ok()
    }
}
