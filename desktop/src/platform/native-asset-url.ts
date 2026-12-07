import { convertFileSrc } from "@tauri-apps/api/core";

export function buildNativeAssetUrl(path: string): string {
  return /^(?:blob:|data:|https?:)/u.test(path) ? path : convertFileSrc(path);
}

/** 剪贴板等外部引用只能走任务授权入口，不能回退为本地文件路径。 */
export function buildAuthorizedTaskAttachmentUrl(
  projectId: string,
  taskId: string,
  attachmentId: string,
  transport: "legacy" | "acp" = "acp",
): string {
  return `${convertFileSrc("read", "task-attachment")}?${new URLSearchParams({ projectId, taskId, attachmentId, ...(transport === "acp" ? { acp: "1" } : {}) })}`;
}

/** 历史引用和 ACP 队列快照按项目和任务校验后读取；本地 Codex 路径走原生 asset 协议。 */
export function buildNativeTaskAttachmentUrl(
  projectId: string,
  taskId: string,
  attachmentId: string,
  transport: "legacy" | "acp" = "acp",
): string {
  const isAcpQueueAttachment = transport === "acp" && attachmentId.startsWith("queue-");
  if (!attachmentId.startsWith("history-") && !isAcpQueueAttachment) {
    return buildNativeAssetUrl(attachmentId);
  }
  return buildAuthorizedTaskAttachmentUrl(projectId, taskId, attachmentId, transport);
}
