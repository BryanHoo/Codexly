import {
  MAX_AGENT_FILE_BYTES,
  MAX_AGENT_FILE_TOTAL_BYTES,
  MAX_AGENT_HISTORY_IMAGES,
  MAX_AGENT_IMAGES,
  MAX_AGENT_IMAGE_BYTES,
  MAX_AGENT_IMAGE_TOTAL_BYTES,
  MAX_AGENT_TEXT_BYTES,
  type AgentMessageAttachment,
} from "@codexly/protocol";
import { mapPromptAttachments } from "./composer-submission.js";

const prefix = "Codexly message v1\n";

type CopiedMessage = Readonly<{
  projectId: string;
  taskId: string;
  text: string;
  attachments: readonly AgentMessageAttachment[];
}>;

export function encodeMessageClipboard(message: CopiedMessage): string {
  // 系统文本剪贴板兼容桌面原生插件与 HTTP 部署，附件正文留在来源任务的授权存储中。
  return message.attachments.length === 0 ? message.text : prefix + JSON.stringify(message);
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    value !== "." &&
    value !== ".."
  );
}

function isAttachment(value: unknown): value is AgentMessageAttachment {
  if (typeof value !== "object" || value === null) return false;
  const { id, kind, mediaType, name, size } = value as Record<string, unknown>;
  return (
    isIdentifier(id) &&
    (kind === "file" || kind === "image" || kind === "text" || kind === "directory") &&
    typeof mediaType === "string" &&
    mediaType.length > 0 &&
    mediaType.length <= 255 &&
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    typeof size === "number" &&
    Number.isSafeInteger(size) &&
    size > 0
  );
}

export function decodeMessageClipboard(text: string): CopiedMessage | undefined {
  // 原生剪贴板可能把文本换行转换为 CRLF；JSON 正文中的换行已经转义。
  const prefixLength = text.startsWith(prefix)
    ? prefix.length
    : text.startsWith("Codexly message v1\r\n")
      ? prefix.length + 1
      : 0;
  if (prefixLength === 0) return undefined;
  try {
    const message = JSON.parse(text.slice(prefixLength)) as Partial<CopiedMessage> | null;
    if (
      !isIdentifier(message?.projectId) ||
      !isIdentifier(message.taskId) ||
      typeof message.text !== "string" ||
      !Array.isArray(message.attachments) ||
      message.attachments.length === 0 ||
      message.attachments.length > MAX_AGENT_HISTORY_IMAGES ||
      !message.attachments.every(isAttachment)
    )
      return undefined;
    return {
      projectId: message.projectId,
      taskId: message.taskId,
      text: message.text,
      attachments: message.attachments,
    };
  } catch {
    return undefined;
  }
}

export async function readCopiedAttachments(
  message: CopiedMessage,
  buildUrl: (projectId: string, taskId: string, id: string) => string,
  signal: AbortSignal,
  existing: readonly Pick<AgentMessageAttachment, "kind" | "size">[] = [],
) {
  let images = 0;
  let imageBytes = 0;
  let fileBytes = 0;
  for (const { kind, size } of existing) {
    if (kind === "image") {
      images++;
      imageBytes += size;
    } else fileBytes += size;
  }
  // 先按草稿剩余容量筛选，跳过异常项仍可恢复后续小文件。目录必须由用户在目标任务重新授权。
  const accepted = message.attachments.filter(({ kind, size }) => {
    if (kind === "directory") return false;
    if (kind === "image") {
      if (
        images >= MAX_AGENT_IMAGES ||
        size > MAX_AGENT_IMAGE_BYTES ||
        imageBytes + size > MAX_AGENT_IMAGE_TOTAL_BYTES
      )
        return false;
      images++;
      imageBytes += size;
    } else {
      if (size > MAX_AGENT_FILE_BYTES || fileBytes + size > MAX_AGENT_FILE_TOTAL_BYTES)
        return false;
      fileBytes += size;
    }
    return true;
  });
  const read = async ({ id, kind, mediaType, name, size }: AgentMessageAttachment) => {
    try {
      const response = await fetch(buildUrl(message.projectId, message.taskId, id), { signal });
      // 大小声明来自剪贴板。未压缩响应如已知长度，在构建 Blob 前拒绝不匹配的正文。
      const length = response.headers.get("content-length");
      if (
        !response.ok ||
        (length !== null && !response.headers.has("content-encoding") && Number(length) !== size)
      ) {
        await response.body?.cancel();
        return;
      }
      const blob = await response.blob();
      if (blob.size !== size) return;
      return {
        file: new File([blob], name, { type: blob.type || mediaType }),
        kind: kind === "text" && size > MAX_AGENT_TEXT_BYTES ? ("file" as const) : kind,
      };
    } catch {
      // 单个附件失效不影响同批其他项，切换任务则立即停止派发整批读取。
      signal.throwIfAborted();
    }
  };
  const result: { file: File; kind: AgentMessageAttachment["kind"] }[] = [];
  // 小附件按设备并发读取，大附件独占一批，避免 WebView 同时构建多份大 Blob。
  let batch: AgentMessageAttachment[] = [];
  let bytes = 0;
  const flush = async () => {
    const files = await mapPromptAttachments(batch, read, signal);
    for (const entry of files) if (entry) result.push(entry);
    batch = [];
    bytes = 0;
  };
  for (const item of accepted) {
    if (batch.length && bytes + item.size > MAX_AGENT_TEXT_BYTES) await flush();
    batch.push(item);
    bytes += item.size;
  }
  if (batch.length) await flush();
  return result;
}
