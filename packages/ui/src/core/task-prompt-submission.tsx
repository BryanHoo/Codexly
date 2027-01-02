import type { AcpConfigOption } from "@codexly/protocol";
import { useServerScope } from "./server-scope.js";
import { resolveIdempotencyAttempt } from "./idempotency-attempt.js";
import { useCallback, useSyncExternalStore } from "react";
import { v4 as createUuid } from "uuid";
import type { AgentAttachment, AgentAttachmentUploadResponse } from "@codexly/protocol";
import type {
  BrowserPromptInputAttachment,
  PromptInputAttachment,
} from "../agent/prompt-input-context.js";
import { mapPromptAttachments, uploadOnce } from "@codexly/frontend-core/composer-submission";

export function createPromptUploader(
  scope: {
    attachmentUploadPromises: { current: Map<string, Promise<AgentAttachment>> };
    uploadedAttachments: { current: Map<string, AgentAttachment> };
    uploadAttempts: { current: Map<string, string> };
  },
  upload: (
    input: { content: File; kind: AgentAttachment["kind"]; name: string },
    key: string,
  ) => Promise<AgentAttachmentUploadResponse>,
  submission?: ReturnType<typeof beginTaskPrompt>,
) {
  // 排队期间可能切换项目。捕获本次批次的三个映射，后续文件不会读写新任务的上传记录。
  const pending = scope.attachmentUploadPromises.current;
  const uploaded = scope.uploadedAttachments.current;
  const attempts = scope.uploadAttempts.current;
  return async ({ id, file, kind, name }: BrowserPromptInputAttachment) => {
    const cached = uploaded.get(id);
    if (cached) return cached;
    return uploadOnce(pending, id, async () => {
      const key = submission?.uploadKey(id, createUuid) ?? attempts.get(id) ?? createUuid();
      if (!submission) attempts.set(id, key);
      const { attachment } = await upload({ content: file, kind, name }, key);
      uploaded.set(id, attachment);
      return attachment;
    });
  };
}

type Attempt = Readonly<{ fingerprint: string; key: string }>;
type Submission = Readonly<{
  pending: boolean;
  error?: Error;
  attempt?: Attempt;
  uploadKeys?: ReadonlyMap<string, string>;
}>;
type Scope = string | undefined;

const submissions = new Map<string, Submission>();
const listeners = new Map<string, Set<() => void>>();

export function taskPromptScope(projectId: string, taskId: string | undefined): Scope {
  return taskId === undefined ? undefined : JSON.stringify([projectId, taskId]);
}

function publish(scope: string, state?: Submission): void {
  if (state) submissions.set(scope, state);
  else submissions.delete(scope);
  listeners.get(scope)?.forEach((listener) => {
    listener();
  });
}

function serverScope(scope: Scope, connectionId?: string) {
  return connectionId && scope ? `${connectionId}:${scope}` : scope;
}

export function useTaskPromptSubmission(task: Scope) {
  const scope = serverScope(task, useServerScope()?.id);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (scope === undefined) return () => undefined;
      const scoped = listeners.get(scope) ?? new Set<() => void>();
      listeners.set(scope, scoped);
      scoped.add(listener);
      return () => {
        scoped.delete(listener);
        if (scoped.size === 0) listeners.delete(scope);
      };
    },
    [scope],
  );
  const read = () => (scope === undefined ? undefined : submissions.get(scope));
  return useSyncExternalStore(subscribe, read, () => undefined);
}

export function beginTaskPrompt(task: Scope, connectionId?: string) {
  const scope = serverScope(task, connectionId);
  const previous = scope === undefined ? undefined : submissions.get(scope);
  if (previous?.pending) return undefined;
  // 按任务保留在途占用与上次请求键，窗口卸载或切换时仍可用原身份重试。
  const pending = { pending: true };
  if (scope !== undefined) publish(scope, pending);
  let attempt = previous?.attempt;
  const uploadKeys = new Map<string, string>();
  return {
    uploadKey(id: string, create: () => string) {
      // 附件上传沿用原键，重试时才会拿到同一附件 ID 和同一回合指纹。
      const key = uploadKeys.get(id) ?? previous?.uploadKeys?.get(id) ?? create();
      uploadKeys.set(id, key);
      return key;
    },
    resolveAttempt(resolve: (previous?: Attempt) => Attempt) {
      attempt = resolve(attempt);
      return attempt;
    },
    finish(error?: Error) {
      if (scope === undefined || submissions.get(scope) !== pending) return;
      publish(
        scope,
        error ? { pending: false, error, uploadKeys, ...(attempt ? { attempt } : {}) } : undefined,
      );
    },
  };
}

export function useTaskPromptPending(projectId: string, taskId: string | undefined): boolean {
  return useTaskPromptSubmission(taskPromptScope(projectId, taskId))?.pending === true;
}

type ResolvedAttachment = AgentAttachment & Pick<PromptInputAttachment, "detail">;
type UploadAttachment = (attachment: BrowserPromptInputAttachment) => Promise<AgentAttachment>;

export async function resolvePromptAttachment(
  attachment: PromptInputAttachment,
  upload: UploadAttachment,
): Promise<ResolvedAttachment> {
  const file = attachment.source === "host" ? attachment.attachment : await upload(attachment);
  return file.kind === "image" && attachment.detail !== undefined
    ? { ...file, detail: attachment.detail }
    : file;
}

function hostedAttachment(file: ResolvedAttachment, url: string): PromptInputAttachment {
  return {
    ...file,
    attachment: file,
    previewUrl: file.kind === "image" ? url : "",
    source: "host",
  };
}

// 草稿持有项目范围的引用，提交后只能从任务附件端点读取。客户端不向智能体传递路径或媒体声明。
export function persistPromptAttachments(
  client: { getProjectAttachmentUrl(project: string, id: string): string },
  projectId: string,
  attachments: readonly PromptInputAttachment[],
  upload: UploadAttachment,
) {
  return mapPromptAttachments(attachments, async (attachment) => {
    const file = await resolvePromptAttachment(attachment, upload);
    return hostedAttachment(file, client.getProjectAttachmentUrl(projectId, file.id));
  });
}
export function createHostedPromptAttachments(
  client: { getTaskAttachmentUrl(project: string, task: string, id: string): string },
  projectId: string,
  taskId: string,
  files: readonly ResolvedAttachment[],
) {
  return files.map((file) =>
    hostedAttachment(file, client.getTaskAttachmentUrl(projectId, taskId, file.id)),
  );
}

/** 停止按钮在附件上传前就需要提交键。用草稿身份、配置值与附件标识比较本次意图，
 * 不把二进制或可变化的预览链接填入指纹。投递未知保留原键，成功或明确取消才释放。 */
export function resolveAcpAttempt(
  previous: { current: Attempt | undefined },
  submission: ReturnType<typeof beginTaskPrompt>,
  input: {
    projectId: string;
    taskId: string | undefined;
    workspacePath: string | undefined;
    engine: string | undefined;
    config: readonly AcpConfigOption[] | undefined;
    text: string;
    skills: readonly { id: string; name: string }[];
    files: readonly PromptInputAttachment[];
  },
) {
  const fingerprint = JSON.stringify({
    ...input,
    skills: input.skills.map(({ id, name }) => [id, name]),
    config: input.config?.map((option) => [option.id, option.currentValue]),
    files: input.files.map((file) => [file.source, file.id, file.detail]),
  });
  const attempt = resolvePromptAttempt(previous.current, submission, fingerprint);
  if (!submission) previous.current = attempt;
  return attempt;
}

export function resolvePromptAttempt(
  previous: Attempt | undefined,
  submission: ReturnType<typeof beginTaskPrompt>,
  fingerprint: string,
) {
  return submission
    ? submission.resolveAttempt((last) => resolveIdempotencyAttempt(last, fingerprint))
    : resolveIdempotencyAttempt(previous, fingerprint);
}
