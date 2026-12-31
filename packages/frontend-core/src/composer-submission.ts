import { isSubmissionOutcomeUnknown } from "./prompt-delivery.js";

type AttachmentModalityInput = Readonly<{
  kind: string;
  mediaType: string;
  name: string;
}>;

export function findUnsupportedInputModality(
  attachments: readonly AttachmentModalityInput[],
  inputModalities: readonly string[] | undefined,
): "image" | undefined {
  // ACP 仅将图片作为原生媒体输入。录音等普通文件传递授权链接，扩展名和 MIME 不代表模型输入类型。
  // 自定义 /models 目录可以省略输入能力，此时仍由供应商校验。
  if (
    inputModalities &&
    !inputModalities.includes("image") &&
    attachments.some(({ kind }) => kind === "image")
  )
    return "image";
}

export function promptInputError(
  goal: boolean,
  text: string,
  files: readonly AttachmentModalityInput[],
  skillCount: number,
  modalities: readonly string[] | undefined,
) {
  if (goal) {
    if (!text) return "composer.goalObjectiveRequired";
    // 与原生字符计数一致，代理对只计一次，超长输入无需展开整段文本。
    if (text.length > 8000 || (text.length > 4000 && Array.from(text).length > 4000))
      return "composer.goalObjectiveTooLong";
    if (files.length || skillCount) return "composer.goalStructuredInputUnsupported";
  }
  const unsupported = findUnsupportedInputModality(files, modalities);
  if (unsupported === "image") return "composer.modelImageInputUnsupported";
}

// 发送、暂存和恢复共用同一批处理策略。给输入与控制请求留出资源，按原选择顺序组装结果。
export async function mapPromptAttachments<T, R>(
  files: readonly T[],
  resolve: (file: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const cores = typeof navigator === "undefined" ? 4 : navigator.hardwareConcurrency || 4;
  const concurrency = Math.min(files.length, 4, Math.max(2, Math.floor(cores / 2)));
  const results = new Array<R>(files.length);
  const queue = files.entries();
  let failed = false;
  async function worker() {
    for (const [index, file] of queue) {
      if (failed) return;
      signal?.throwIfAborted();
      try {
        results[index] = await resolve(file);
      } catch (error) {
        // 已开始的上传可能同时被草稿引用，保留其回执，只停止派发本批剩余文件。
        failed = true;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

// 草稿保存和发送可同时请求同一附件。切换任务后，旧请求不得清掉新作用域的上传。
export async function uploadOnce<T>(
  pending: Map<string, Promise<T>>,
  id: string,
  upload: () => Promise<T>,
): Promise<T> {
  const existing = pending.get(id);
  if (existing) return existing;
  const promise = upload();
  pending.set(id, promise);
  try {
    return await promise;
  } finally {
    if (pending.get(id) === promise) pending.delete(id);
  }
}

export function toPromptSubmissionError(error: unknown, t: (key: string) => string): Error {
  if (isSubmissionOutcomeUnknown(error)) return new Error(t("composer.submissionOutcomeUnknown"));
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    const key = (
      {
        QUEUE_CHANGED: "composer.queueChanged",
        CODEX_THREAD_BUSY: "composer.threadBusy",
        GOAL_OBJECTIVE_REQUIRED: "composer.goalObjectiveRequired",
        GOAL_OBJECTIVE_TOO_LONG: "composer.goalObjectiveTooLong",
        GOAL_STRUCTURED_INPUT_UNSUPPORTED: "composer.goalStructuredInputUnsupported",
      } as Readonly<Record<string, string>>
    )[error.code];
    if (key !== undefined)
      return Object.assign(new Error(t(key), { cause: error }), { code: error.code });
  }
  return error instanceof Error ? error : new Error(t("composer.operationFailed"));
}
