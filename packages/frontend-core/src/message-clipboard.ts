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
    (kind === "file" || kind === "image" || kind === "text") &&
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
) {
  const images = message.attachments.filter(({ kind }) => kind === "image");
  const files = message.attachments.filter(({ kind }) => kind !== "image");
  // 校验剪贴板声明的总量后再发起读取，并限制并发，避免批量粘贴同时占用宿主和 WebView 的内存。
  if (
    images.length > MAX_AGENT_IMAGES ||
    images.some(({ size }) => size > MAX_AGENT_IMAGE_BYTES) ||
    files.some(
      ({ kind, size }) => size > (kind === "text" ? MAX_AGENT_TEXT_BYTES : MAX_AGENT_FILE_BYTES),
    ) ||
    images.reduce((total, { size }) => total + size, 0) > MAX_AGENT_IMAGE_TOTAL_BYTES ||
    files.reduce((total, { size }) => total + size, 0) > MAX_AGENT_FILE_TOTAL_BYTES
  )
    throw new Error("Copied attachments exceed the composer limits");

  const result: { file: File; kind: AgentMessageAttachment["kind"] }[] = [];
  for (const { id, kind, mediaType, name, size } of message.attachments) {
    const response = await fetch(buildUrl(message.projectId, message.taskId, id), { signal });
    if (!response.ok) throw new Error(`Unable to read attachment: ${name}`);
    const blob = await response.blob();
    if (blob.size !== size) throw new Error(`Unexpected attachment size: ${name}`);
    result.push({ file: new File([blob], name, { type: blob.type || mediaType }), kind });
  }
  return result;
}
