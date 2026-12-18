import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { detectImageMediaType } from "@codexly/core/historical-attachment-files";
import type { HistoricalTaskAttachments } from "@codexly/core/task-attachments";
import {
  MAX_AGENT_IMAGE_BYTES,
  MAX_AGENT_IMAGES,
  type AgentMessageAttachment,
  type AgentTurn,
} from "@codexly/protocol";
import { continuationFileName } from "./task-continuation-file.js";
import { continuationHeading } from "./task-continuation.js";
import type { AcpHistoryCache } from "./history-cache.js";

const marker = "[@image](data:image/";
const header = /^(png|jpeg|gif|webp);base64,/u;
const continuation = /^回答续文-[1-9][0-9]*\.txt$/u;
const maxEncoded = Math.ceil(MAX_AGENT_IMAGE_BYTES / 3) * 4;
// 旧回合最多保留 512 KiB 内联文字和 12 MiB 续文。
const maxLegacyText = (12 * 1024 + 512) * 1024;
type ImageBlock = Extract<ContentBlock, { type: "image" }>;
type TextBlock = Extract<ContentBlock, { type: "text" }>;

/** Codex 回放把原生 input_image 拼入同一条用户文字。只识别完整的媒体标记。 */
export function codexHistoryImageBlocks(text: string): (TextBlock | ImageBlock)[] | undefined {
  let start = text.indexOf(marker);
  if (start < 0) return undefined;
  const blocks: (TextBlock | ImageBlock)[] = [];
  let textStart = 0;
  for (let images = 0; start >= 0 && images < MAX_AGENT_IMAGES;) {
    const subtypeStart = start + marker.length;
    const match = header.exec(text.slice(subtypeStart, subtypeStart + 24));
    const dataStart = subtypeStart + (match?.[0].length ?? 0);
    const nextMarker = text.indexOf(marker, dataStart);
    // 相邻标记之间最多扫描一次。连续残缺链接不能反复扫描整段后缀。
    const span = nextMarker < 0 ? text.length - dataStart : nextMarker - dataStart;
    const closing = match?.[1]
      ? text.slice(dataStart, dataStart + Math.min(maxEncoded + 1, span)).indexOf(")")
      : -1;
    const end = dataStart + closing;
    if (match?.[1] && closing > 0) {
      const data = text.slice(dataStart, end);
      const mimeType = `image/${match[1]}`;
      const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
      const size = (data.length / 4) * 3 - padding;
      // 只解码头部用于识别类型，整张图片的校验和保存交给现有附件 Worker。
      if (
        data.length % 4 === 0 &&
        size <= MAX_AGENT_IMAGE_BYTES &&
        !/[^a-zA-Z0-9+/]/u.test(data.slice(0, data.length - padding)) &&
        detectImageMediaType(Buffer.from(data.slice(0, 32), "base64")) === mimeType
      ) {
        if (start > textStart) blocks.push({ type: "text", text: text.slice(textStart, start) });
        blocks.push({ type: "image", data, mimeType });
        textStart = end + 1;
        images++;
      }
    }
    start = text.indexOf(marker, Math.max(start + marker.length, textStart));
  }
  if (blocks.length === 0) return undefined;
  if (textStart < text.length) blocks.push({ type: "text", text: text.slice(textStart) });
  return blocks;
}

type UserMessage = Extract<AgentTurn["items"][number], { type: "message" }>;

function legacyImageMessage(item: AgentTurn["items"][number]): item is UserMessage {
  return item.type === "message" && item.role === "user" && item.text.includes(marker);
}

async function restoreMessage(
  item: UserMessage,
  taskId: string,
  storage: HistoricalTaskAttachments,
): Promise<UserMessage> {
  const attachments = item.attachments ?? [];
  const overflow = attachments.filter(
    ({ kind, name }) => kind === "text" && continuation.test(name),
  );
  const parts = [item.text];
  let length = item.text.length;
  // 仅自动生成的连续续文参与重组。缺失或无法校验的分段保留原记录。
  for (const [index, attachment] of overflow.entries()) {
    if (attachment.name !== `回答续文-${String(index + 1)}.txt`) return item;
    const part = await storage.read(taskId, attachment.id);
    if (part?.kind !== "text") return item;
    length += part.content.byteLength;
    if (length > maxLegacyText) return item;
    parts.push(Buffer.from(part.content).toString("utf8"));
  }
  const blocks = codexHistoryImageBlocks(parts.join(""));
  if (!blocks) return item;
  const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  // 图片恢复仅处理可以安全放回原消息的正文，其他长文本继续沿用已有附件。
  if (Buffer.byteLength(text) > 512 * 1024) return item;
  const files = new Map<string, AgentMessageAttachment>(
    attachments.filter((file) => !overflow.includes(file)).map((file) => [file.id, file]),
  );
  for (const block of blocks) {
    if (block.type !== "image" || !block.data) continue;
    const attachment = await storage.addBase64(taskId, {
      encoded: block.data,
      name: `图片.${block.mimeType.slice(6)}`,
      mediaType: block.mimeType,
      image: true,
    });
    if (attachment?.kind !== "image") return item;
    files.set(attachment.id, attachment);
  }
  return { ...item, text, attachments: [...files.values()] };
}

const recordMarker = continuationFileName + "\n" + continuationHeading;

function legacyRecord(item: AgentTurn["items"][number]): item is UserMessage {
  return item.type === "message" && item.role === "user" && item.text.includes(recordMarker);
}

async function restoreHistoryAttachments(
  turn: AgentTurn,
  taskId: string,
  storage: HistoricalTaskAttachments,
): Promise<AgentTurn> {
  const items: AgentTurn["items"][number][] = [];
  for (const item of turn.items) {
    const message = legacyImageMessage(item) ? await restoreMessage(item, taskId, storage) : item;
    if (!legacyRecord(message)) {
      items.push(message);
      continue;
    }
    // ACP 回放可能丢失块边界。只拆出生成器的完整文件头，不从正文推断来源任务身份。
    const start = message.text.indexOf(recordMarker);
    const text = message.text.slice(start + continuationFileName.length + 1);
    const files = await storage.prepare(taskId, {
      text: "",
      images: [],
      files: [],
      skills: [],
      textAttachments: [{ name: continuationFileName, text }],
    });
    items.push({
      ...message,
      text: message.text.slice(0, start),
      attachments: [...(message.attachments ?? []), ...files],
    });
  }
  return items.some((item, index) => item !== turn.items[index]) ? { ...turn, items } : turn;
}

/** 旧投影按读取页修复，同一代际内复用已转换的附件引用。 */
export class AcpHistoryAttachmentRepair {
  readonly #recent = new Map<string, Promise<AgentTurn>>();

  constructor(private readonly cache: AcpHistoryCache) {}

  read(task: string, generation: string, turn: AgentTurn): AgentTurn | Promise<AgentTurn> {
    if (
      !turn.id.startsWith("acp:history:") ||
      !turn.items.some((item) => legacyImageMessage(item) || legacyRecord(item))
    )
      return turn;
    const key = JSON.stringify([task, generation, turn.id]);
    const previous = this.#recent.get(key);
    if (previous) return previous;
    const repair = restoreHistoryAttachments(turn, task, this.cache.content(task))
      .catch(() => turn)
      .then((repaired) => {
        if (repaired === turn && this.#recent.get(key) === repair) this.#recent.delete(key);
        return repaired;
      });
    if (this.#recent.size >= 8) {
      const oldest = this.#recent.keys().next().value;
      if (oldest !== undefined) this.#recent.delete(oldest);
    }
    this.#recent.set(key, repair);
    return repair;
  }
}
