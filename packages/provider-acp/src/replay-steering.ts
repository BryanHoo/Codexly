import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import type { ReadableStreamReadResult } from "node:stream/web";
import type { HistoricalTaskAttachments } from "@codexly/core/task-attachments";
import {
  MAX_AGENT_FILE_TOTAL_BYTES,
  MAX_AGENT_IMAGES,
  MAX_AGENT_TEXT_BYTES,
  type AgentItem,
  type AgentTurn,
} from "@codexly/protocol";
import { contentText, mediaInput } from "./message-projection.js";
import { USER_CONTINUATION } from "./turn-content.js";

type UserMessage = Extract<AgentItem, { type: "message" }>;
type UserUpdate = Extract<SessionUpdate, { sessionUpdate: "user_message_chunk" }>;

export function userUpdate(update: SessionUpdate): UserUpdate | undefined {
  if (update.sessionUpdate === "user_message_chunk") return update;
  return undefined;
}

export function isUser(item: AgentItem): item is UserMessage {
  return item.type === "message" && item.role === "user";
}

export interface ReplayAttachments {
  storage: HistoricalTaskAttachments;
  content: HistoricalTaskAttachments;
  taskId: string;
}

// 补回回答会改变整轮指纹。没有可比的消息 ID 时，只接受完整的接续提示词和附件回显。
export async function matchesContinuation(
  local: AgentTurn,
  replay: AgentTurn,
  files: ReplayAttachments,
): Promise<boolean> {
  const original = local.items.find(isUser);
  if (!original?.attachments?.some((file) => file.continuationSourceTaskId)) return false;
  const echoed = replay.items.find(isUser);
  if (!echoed || echoed.text === original.text) return false;
  return matchesSteering(echoed.text, original, files);
}

export async function matchesSteering(
  echoed: string,
  message: UserMessage,
  { storage, content, taskId }: ReplayAttachments,
): Promise<boolean> {
  if (!echoed.startsWith(message.text)) return false;
  let rest = echoed.slice(message.text.length);
  let attachments = message.attachments ?? [];
  const last = attachments.at(-1);
  // 续文属于原始正文，不带上传文件名。只认正文仓储中的引用，避免误判同名用户附件。
  if (last?.kind === "text" && last.name === USER_CONTINUATION) {
    const continuation = await content.read(taskId, last.id);
    if (continuation) {
      const suffix = Buffer.from(continuation.content).toString("utf8");
      if (!rest.startsWith(suffix)) return false;
      rest = rest.slice(suffix.length);
      attachments = attachments.slice(0, -1);
    }
  }
  if (echoed && !rest) return true;
  // 按提交顺序核对附件展开后的正文。Codex 会将文件引用回放成带 @ 的 Markdown 链接。
  for (const attachment of attachments) {
    if (attachment.kind !== "text") continue;
    const stored = await storage.read(taskId, attachment.id);
    if (!stored) return false;
    const text = attachment.name + "\n" + new TextDecoder().decode(stored.content);
    if (!rest.startsWith(text)) return false;
    rest = rest.slice(text.length);
  }
  for (const { kind, name } of attachments) {
    if (kind === "text") continue;
    if (kind === "image" && rest.startsWith("[图片]")) {
      rest = rest.slice("[图片]".length);
      continue;
    }
    const prefix = [`[${name}](file://`, `[@${name}](file://`].find((link) =>
      rest.startsWith(link),
    );
    const end = prefix === undefined ? -1 : rest.indexOf(")", prefix.length);
    if (end < 0) return false;
    rest = rest.slice(end + 1);
  }
  return echoed.length > 0 && rest.length === 0;
}

export async function readSteeringCandidate(
  user: UserUpdate,
  read: () => Promise<ReadableStreamReadResult<SessionUpdate>>,
  isRoot: (value: SessionUpdate) => boolean,
) {
  const id = user.messageId ?? "user";
  let text = "";
  let encodedLength = 0;
  let next: ReadableStreamReadResult<SessionUpdate>;
  const media: { offset: number; labelLength: number; fragment: UserUpdate }[] = [];
  let fragment: UserUpdate | undefined = user;
  do {
    const label = contentText(fragment.content);
    const encoded = mediaInput(fragment.content)?.encoded;
    if (
      encoded &&
      media.length < MAX_AGENT_IMAGES &&
      encodedLength + encoded.length <= Math.ceil((MAX_AGENT_FILE_TOTAL_BYTES * 4) / 3) + 4
    ) {
      encodedLength += encoded.length;
      media.push({ offset: text.length, labelLength: label.length, fragment });
    }
    text += label;
    next = await read();
    if (text.length > MAX_AGENT_TEXT_BYTES * 2 || next.done || !isRoot(next.value)) break;
    fragment = userUpdate(next.value);
  } while (fragment?.messageId === id);

  return {
    text,
    next,
    *updates(): Generator<UserUpdate> {
      // 与本地引导正文不匹配时，按原位置重放新消息的富内容。
      let offset = 0;
      const appendText = (value: string): UserUpdate => ({
        sessionUpdate: "user_message_chunk",
        messageId: id,
        content: { type: "text", text: value },
      });
      for (const block of media) {
        if (offset < block.offset) yield appendText(text.slice(offset, block.offset));
        yield block.fragment;
        offset = block.offset + block.labelLength;
      }
      if (!media.length || offset < text.length) yield appendText(text.slice(offset));
    },
  };
}
