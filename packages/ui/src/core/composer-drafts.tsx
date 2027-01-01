import {
  type PromptDocumentPart,
  type ProjectTodoDraft,
  isProjectTodoDraft,
} from "@codexly/protocol";
import type { PromptInputAttachment } from "../agent/prompt-input-context.js";
export type ComposerDraft = Readonly<{
  attachments: readonly PromptInputAttachment[];
  content: readonly PromptDocumentPart[];
}>;
interface PreviewClient {
  getProjectAttachmentUrl(projectId: string, id: string): string;
}
export function hostedDraft(
  projectId: string,
  draft: ProjectTodoDraft,
  client?: PreviewClient,
): ComposerDraft {
  return {
    content: draft.content,
    attachments: draft.attachments.map((attachment) => ({
      ...attachment,
      attachment,
      source: "host" as const,
      previewUrl: client?.getProjectAttachmentUrl(projectId, attachment.id) ?? "",
    })),
  };
}
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export interface CachedDraft {
  draft: ComposerDraft;
  version?: number;
}
const emptyDraft: ComposerDraft = { attachments: [], content: [] };

export function createComposerDraftScope(projectId: string, taskId?: string): string {
  return JSON.stringify([projectId, taskId ?? "draft"]);
}

export function createProjectTodoComposerScope(projectId: string, todoId: string): string {
  return JSON.stringify([projectId, "project-todo", todoId]);
}

function releasePreviews(draft: ComposerDraft | undefined, retained?: ComposerDraft) {
  if (!draft?.attachments.length || draft.attachments === retained?.attachments) return;
  const kept = new Set(retained?.attachments.map((item) => item.previewUrl));
  for (const item of draft.attachments)
    if (item.previewUrl.startsWith("blob:") && !kept.has(item.previewUrl))
      URL.revokeObjectURL(item.previewUrl);
}

// 尚未发布的输入属于当前设备的界面状态。项目、任务和待办分别隔离，避免在切换分屏时跨作用域恢复。
// 仍使用既有偏好键，切换后台或升级应用时不会丢掉用户尚未发送的内容。
export function createComposerDraftStore(
  storage?: DraftStorage,
  onError?: (e: unknown) => void,
  client?: PreviewClient,
) {
  const prefix = "codexly:composer-draft:v1:";
  const entries = new Map<string, CachedDraft | undefined>();
  const load = (scope: string): CachedDraft | undefined => {
    if (entries.has(scope)) return entries.get(scope);
    let value: CachedDraft | undefined;
    try {
      const raw = storage?.getItem(prefix + scope);
      if (raw) {
        // 旧缓存曾序列化预览 URL。只恢复经过协议验证的元数据，地址按本次连接重新生成。
        const { content, attachments, version } = JSON.parse(raw) as ComposerDraft & {
          version?: number;
        };
        const document = {
          content,
          attachments: attachments.map((item) =>
            item.source === "host"
              ? {
                  ...item.attachment,
                  ...(item.detail === undefined ? {} : { detail: item.detail }),
                }
              : null,
          ),
        };
        const [projectId] = JSON.parse(scope) as [string];
        if (typeof projectId === "string" && isProjectTodoDraft(document)) {
          value = {
            draft: hostedDraft(projectId, document, client),
            ...(version !== undefined && Number.isSafeInteger(version) && version > 0
              ? { version }
              : {}),
          };
        }
      }
    } catch {
      // 保留损坏的旧记录以便恢复，不能因为单个键无法解码而阻塞其他编辑器。
    }
    entries.set(scope, value);
    return value;
  };
  const put = (scope: string, draft?: ComposerDraft, version?: number) => {
    releasePreviews(entries.get(scope)?.draft, draft);
    if (draft === undefined) entries.delete(scope);
    else entries.set(scope, { draft, ...(version === undefined ? {} : { version }) });
    if (!storage) return;
    try {
      if (draft === undefined) storage.removeItem(prefix + scope);
      else
        storage.setItem(
          prefix + scope,
          JSON.stringify({
            // 浏览器 File 没有稳定的本机路径，上传确认前只由当前输入框持有。
            attachments: draft.attachments.filter((file) => file.source === "host"),
            content: draft.content,
            version,
          }),
        );
    } catch (error) {
      // 存储空间不足时仍然保留本次会话的草稿。
      onError?.(error);
    }
  };
  const read = (scope: string) => load(scope)?.draft ?? emptyDraft;
  return {
    read,
    load,
    put,
    clear(scope: string) {
      put(scope);
    },
    update(scope: string, apply: (draft: ComposerDraft) => ComposerDraft) {
      const next = apply(read(scope));
      put(scope, next.content.length || next.attachments.length ? next : undefined);
    },
    dispose() {
      for (const entry of entries.values()) releasePreviews(entry?.draft);
      entries.clear();
    },
  };
}
