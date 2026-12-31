import { buildProjectAttachmentUrl,buildTaskAttachmentUrl } from "@codexly/client";
import { convertFileSrc } from "@tauri-apps/api/core";

export function nativeResourceBase(): string {
  return convertFileSrc("", "task-attachment").replace(/\/$/u, "");
}

export function buildNativeProjectAttachmentUrl(projectId: string, attachmentId: string): string {
  return buildProjectAttachmentUrl(nativeResourceBase(),projectId,attachmentId);
}

export function buildNativeBackgroundUrl(id: string): string {
  return nativeResourceBase() + "/v1/system/backgrounds/" + encodeURIComponent(id);
}

/** 所有历史、排队和新上传的附件都按项目、任务、附件三元组向后台请求。 */
export function buildNativeTaskAttachmentUrl(projectId: string, taskId: string, attachmentId: string): string {
  return buildTaskAttachmentUrl(nativeResourceBase(), projectId, taskId, attachmentId);
}
