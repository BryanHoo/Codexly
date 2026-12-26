import { conversationExportName } from "@codexly/frontend-core/conversation-export";
import type { AgentTask } from "@codexly/protocol";
import type { CodexlyWorkbenchClient } from "../projects/project-queries.js";
import { downloadFile } from "../../shared/utils/download-file.js";

export async function exportTaskConversation(
  client: CodexlyWorkbenchClient,
  task: AgentTask,
): Promise<string> {
  // 由浏览器从响应流构建 Blob，避免在 JS 堆上累积或反序列化整段历史。
  const response = await fetch(client.getTaskExportUrl(task.projectId, task.id), {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json"))
    throw new Error("Conversation export failed");
  const name = conversationExportName();
  downloadFile(name, await response.blob());
  return name;
}
