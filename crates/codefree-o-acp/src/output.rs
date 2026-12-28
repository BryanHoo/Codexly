use crate::*;
use agent_client_protocol::v1::schema::{ContentBlock, EmbeddedResourceResource};
use session::normalize;
use std::collections::HashSet;

pub fn prompt_part(block: ContentBlock) -> Result<Value> {
    let file = |mime: Option<String>, data: String| {
        let mime = mime.unwrap_or_else(|| "application/octet-stream".into());
        json!({"type":"file","mime":mime,"url":format!("data:{mime};base64,{data}")})
    };
    Ok(match block {
        ContentBlock::Text(t) => json!({"type":"text","text":t.text}),
        ContentBlock::Image(i) if !i.data.is_empty() => file(Some(i.mime_type), i.data),
        ContentBlock::Image(i) => {
            json!({"type":"file","mime":i.mime_type,"url":i.uri.filter(|s|!s.is_empty()).ok_or_else(Error::invalid_params)?})
        }
        ContentBlock::Resource(r) => match r.resource {
            EmbeddedResourceResource::TextResourceContents(t) => {
                json!({"type":"text","text":t.text})
            }
            EmbeddedResourceResource::BlobResourceContents(b) => file(b.mime_type, b.blob),
            _ => return Err(Error::invalid_params()),
        },
        ContentBlock::ResourceLink(r) if r.uri.starts_with("file:") && r.uri.ends_with('/') => {
            let path = reqwest::Url::parse(&r.uri)
                .ok()
                .and_then(|u| u.to_file_path().ok())
                .ok_or_else(Error::invalid_params)?;
            json!({"type":"text","text":format!("目录附件路径：{}",json!(path))})
        }
        ContentBlock::ResourceLink(r) => {
            json!({"type":"file","filename":r.name,"mime":r.mime_type.as_deref().unwrap_or("application/octet-stream"),"url":r.uri})
        }
        _ => return Err(Error::invalid_params()),
    })
}

fn change(cwd: &Path, tool: &str, state: &Value) -> Option<Value> {
    if state["status"] != "completed" {
        return None;
    }
    let meta = &state["metadata"];
    let diff = &meta["filediff"];
    if let Ok(file) = string(&diff["file"]) {
        let path = normalize(&cwd.join(file));
        let patch = text(&diff["patch"]);
        // 跳过 Index 前导段，保留原生 hunk 的行号和行尾。
        if let Some(start) = patch
            .starts_with("--- ")
            .then_some(0)
            .or_else(|| patch.find("\n--- ").map(|i| i + 1))
        {
            return Some(
                json!({"type":"content","content":{"type":"text","text":&patch[start..]},"_meta":{"codexly.dev/filePatchPath":path}}),
            );
        }
        if diff["after"].is_string() {
            return Some(
                json!({"type":"diff","path":path,"oldText":diff["before"],"newText":diff["after"]}),
            );
        }
    }
    if tool == "write"
        && meta["exists"] == false
        && let Ok(file) = string(&meta["filepath"])
        && let Some(content) = state["input"]["content"].as_str()
    {
        return Some(json!({"type":"diff","path":normalize(&cwd.join(file)),"newText":content}));
    }
    None
}

fn tool_call(cwd: &Path, part: &Value, update: bool) -> Value {
    let tool = text(&part["tool"]);
    let state = &part["state"];
    let status = match text(&state["status"]) {
        "running" => "in_progress",
        "error" => "failed",
        "completed" => "completed",
        _ => "pending",
    };
    let kind = match tool {
        "bash" | "shell" => "execute",
        "read" => "read",
        "edit" | "write" | "apply_patch" => "edit",
        "grep" | "glob" => "search",
        "webfetch" => "fetch",
        "task" => "think",
        _ => "other",
    };
    let title = [
        text(&state["title"]).trim(),
        text(&state["metadata"]["mcpToolName"]).trim(),
        tool.trim_start_matches('_'),
    ]
    .into_iter()
    .find(|v| !matches!(*v, "" | "Tool"))
    .unwrap_or(tool);
    let mut call = json!({"sessionUpdate":if update {"tool_call_update"} else {"tool_call"},
        "title":title,"kind":kind,"status":status,"toolCallId":part["callID"]});
    let input = &state["input"];
    if !input.is_null() {
        call["rawInput"] = input.clone();
    }
    if let Some(path) = input["filePath"]
        .as_str()
        .or_else(|| input["path"].as_str())
    {
        call["locations"] = json!([{"path":normalize(&cwd.join(path))}]);
    }
    let output = state["output"].as_str().or_else(|| state["error"].as_str());
    if let Some(output) = output {
        call["rawOutput"] = json!(output);
    }
    if let Some(change) = change(cwd, tool, state) {
        call["content"] = json!([change]);
    } else if let Some(value) = output.filter(|s| !s.is_empty()) {
        call["content"] = json!([{"type":"content","content":{"type":"text","text":value}}]);
    }
    call
}

pub struct Output<'a> {
    cx: &'a Connection,
    id: String,
    cwd: &'a Path,
    pub assistants: HashSet<String>,
    parts: HashMap<String, (String, &'static str, usize)>,
    tools: HashSet<String>,
}

impl<'a> Output<'a> {
    pub fn new(cx: &'a Connection, id: &str, cwd: &'a Path) -> Self {
        Self {
            cx,
            id: id.to_owned(),
            cwd,
            assistants: HashSet::new(),
            parts: HashMap::new(),
            tools: HashSet::new(),
        }
    }

    pub fn delta(&mut self, id: &str, value: &str) -> Result<()> {
        if let Some((message, kind, len)) = self.parts.get_mut(id)
            && !value.is_empty()
        {
            *len += value.len();
            notify(
                self.cx,
                &self.id,
                json!({"sessionUpdate":kind,"messageId":message,"content":{"type":"text","text":value}}),
            )?;
        }
        Ok(())
    }

    pub fn part(&mut self, p: &Value, user: bool) -> Result<()> {
        if p["ignored"] == true {
            return Ok(());
        }
        let msg = &p["messageID"];
        let kind = if user {
            "user_message_chunk"
        } else {
            "agent_message_chunk"
        };
        let value = text(&p["text"]);
        let update = match text(&p["type"]) {
            "file" if !text(&p["url"]).is_empty() => {
                let url = text(&p["url"]);
                let content = if let Some((mime, data)) = url
                    .strip_prefix("data:")
                    .and_then(|s| s.split_once(";base64,"))
                    && mime.starts_with("image/")
                    && !data.is_empty()
                {
                    json!({"type":"image","mimeType":mime,"data":data})
                } else {
                    let mut link = json!({"type":"resource_link","uri":url,"name":p["filename"].as_str().unwrap_or("附件")});
                    if p["mime"].is_string() {
                        link["mimeType"] = p["mime"].clone();
                    }
                    link
                };
                json!({"sessionUpdate":kind,"messageId":msg,"content":content})
            }
            "text" | "reasoning" if !user => {
                let id = string(&p["id"])?;
                let kind = if p["type"] == "reasoning" {
                    "agent_thought_chunk"
                } else {
                    kind
                };
                // 每个 part 独立记录已发出的 UTF-8 字节数，完整快照只补发尚未出现的后缀。
                let len = self
                    .parts
                    .entry(id.to_owned())
                    .or_insert_with(|| (text(msg).to_owned(), kind, 0))
                    .2;
                return self.delta(id, value.get(len..).unwrap_or_default());
            }
            "text" | "reasoning" if !value.is_empty() => {
                json!({"sessionUpdate":kind,"messageId":msg,"content":{"type":"text","text":value}})
            }
            "tool" if !user => tool_call(
                self.cwd,
                p,
                !self.tools.insert(string(&p["callID"])?.to_owned()),
            ),
            _ => return Ok(()),
        };
        notify(self.cx, &self.id, update)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_content_does_not_read_files() {
        for (resource, expected) in [
            (
                json!({"uri":"file:///unsaved","text":"未保存"}),
                json!({"type":"text","text":"未保存"}),
            ),
            (
                json!({"uri":"test:blob","mimeType":"image/png","blob":"eA=="}),
                json!({"type":"file","mime":"image/png","url":"data:image/png;base64,eA=="}),
            ),
        ] {
            let block =
                serde_json::from_value(json!({"type":"resource","resource":resource})).unwrap();
            assert_eq!(prompt_part(block).unwrap(), expected);
        }
    }

    #[test]
    fn completed_tools_preserve_mcp_name_and_native_patch() {
        let cwd = std::env::current_dir().unwrap();
        let mut part = json!({"tool":"____workitems_search","callID":"c","state":{"title":"Tool","status":"running","input":{"filePath":"a.ts"}}});
        let first = tool_call(&cwd, &part, false);
        assert_eq!(first["title"], "workitems_search");
        assert_eq!(first["locations"][0]["path"], json!(cwd.join("a.ts")));
        part["tool"] = json!("edit");
        part["state"]["status"] = json!("completed");
        part["state"]["metadata"] = json!({"filediff":{"file":"a.ts","before":"旧","after":"新"}});
        let update = tool_call(&cwd, &part, true);
        assert_eq!(update["sessionUpdate"], "tool_call_update");
        assert_eq!(
            update["content"],
            json!([{"type":"diff","path":cwd.join("a.ts"),"oldText":"旧","newText":"新"}])
        );
        part["state"]["metadata"]["filediff"]["patch"] =
            json!("Index: a.ts\n--- a.ts\n+++ a.ts\n@@ -8 +8 @@\n-旧\n+新");
        let patch = tool_call(&cwd, &part, true);
        assert_eq!(
            patch["content"][0]["_meta"]["codexly.dev/filePatchPath"],
            json!(cwd.join("a.ts"))
        );
        assert_eq!(
            patch["content"][0]["content"]["text"],
            "--- a.ts\n+++ a.ts\n@@ -8 +8 @@\n-旧\n+新"
        );
    }
}
