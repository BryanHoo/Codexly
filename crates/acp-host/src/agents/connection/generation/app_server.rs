use super::*;
use crate::agents::codex::Client;
use tokio::sync::mpsc;

impl Job {
    pub(in crate::agents) async fn generate(
        self,
        client: &Client,
        cwd: &Path,
        values: &Value,
        events: &mut mpsc::Receiver<Value>,
    ) -> Result<Value> {
        if self.stop.is_cancelled() {
            return Err(FAILED);
        }
        // 辅助生成既不写入原生历史也不使用任务权限。服务端必须确认临时只读线程，才能发送用户素材。
        let opened=client.request("thread/start",json!({
            "cwd":cwd,"model":values["model"],"ephemeral":true,"sandbox":"read-only","approvalPolicy":"never",
            "config":{"thread_unload_delay_secs":0},"allowProviderModelFallback":false,
        })).await?;
        if opened["thread"]["ephemeral"] != true
            || opened["sandbox"]["type"] != "readOnly"
            || self.stop.is_cancelled()
        {
            return Err(FAILED);
        }
        let thread = opened["thread"]["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)
            .ok_or(FAILED)?;
        let field = if self.title { "title" } else { "message" };
        let mut params = json!({
            "threadId":thread,"input":[{"type":"text","text":self.prompt}],
            "outputSchema":{"type":"object","properties":{(field):{"type":"string"}},"required":[field],"additionalProperties":false}
        });
        if let Some(effort) = values.get("reasoning_effort") {
            params["effort"] = effort.clone()
        }
        if let Some(tier) = values.get("fast-mode").filter(|v| *v != "off") {
            params["serviceTier"] = tier.clone()
        }
        let started = client.request("turn/start", params).await?;
        let turn = started["turn"]["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 1024)
            .ok_or(FAILED)?;
        let limit = self.answer.lock().map_err(|_| FAILED)?.limit;
        let mut answer = None;
        loop {
            let event = tokio::select! {
                biased;
                _=self.stop.cancelled()=>{
                    let _=client.request("turn/interrupt",json!({"threadId":thread,"turnId":turn})).await;
                    return Err(FAILED)
                }
                event=events.recv()=>event.ok_or(FAILED)?,
            };
            let params = &event["params"];
            if params["threadId"] != thread {
                continue;
            }
            match event["method"].as_str() {
                Some("item/completed")
                    if params["turnId"] == turn
                        && params["item"]["type"] == "agentMessage"
                        && params["item"]["phase"] != "commentary" =>
                {
                    let text = params["item"]["text"]
                        .as_str()
                        .filter(|s| s.len() <= limit)
                        .ok_or(FAILED)?;
                    if answer.replace(text.to_owned()).is_some() {
                        return Err(FAILED);
                    }
                }
                Some("turn/completed") if params["turn"]["id"] == turn => {
                    if params["turn"]["status"] != "completed" || !params["turn"]["error"].is_null()
                    {
                        return Err(FAILED);
                    }
                    return parse(
                        answer.as_deref().ok_or(FAILED)?.trim(),
                        self.title,
                        self.optimize,
                    );
                }
                _ => (),
            }
        }
    }
}
