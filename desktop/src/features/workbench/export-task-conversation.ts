import { conversationExportName } from "@codexly/frontend-core/conversation-export";
import type { AgentTask } from "@codexly/protocol";
import { saveConversationExport } from "../../platform/tauri/conversation-export.js";

export function exportTaskConversation(task: AgentTask): Promise<string | null> {
  return saveConversationExport({
    fileName: conversationExportName(),
    projectId: task.projectId,
    taskId: task.id,
  });
}
