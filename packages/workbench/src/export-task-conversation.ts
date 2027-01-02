import { conversationExportName } from "@codexly/frontend-core/conversation-export";
import type { AgentTask } from "@codexly/protocol";
import type { CodexlyClient } from "@codexly/client";
import { downloadFile } from "./download-file.js";
import type { ProjectSidebarProps } from "./project-sidebar-props.js";

export async function exportTaskConversation(
  client: CodexlyClient,
  task: AgentTask,
  save: ProjectSidebarProps["saveConversationExport"],
): Promise<string | null> {
  const fileName = conversationExportName();
  // 原生窗口在用户选择路径后从同一个导出端点流式落盘，不经 WebView 中转完整历史。
  if (save)
    return save({
      fileName,
      ...(client.connectionId && { connectionId: client.connectionId }),
      projectId: task.projectId,
      taskId: task.id,
    });
  downloadFile(fileName, await client.downloadTaskConversation(task.projectId, task.id));
  return fileName;
}
