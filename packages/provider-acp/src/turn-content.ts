import type { HistoricalTaskAttachments } from "@codexly/core/task-attachments";
import type { AgentItem, AgentTurn } from "@codexly/protocol";
import { replayFingerprint } from "./replay-anchor.js";

const TEXT_INLINE = 512 * 1024;
export const USER_CONTINUATION = "用户消息续文.txt";
const THOUGHT_INLINE = 64 * 1024;
const TOOL_INLINE = 256 * 1024;
const TOOL_FIELD_INLINE = 16 * 1024;
const ANSWER_OVERFLOW = 12 * 1024 * 1024;
const TOOL_OVERFLOW = 4 * 1024 * 1024;
// 附件仓储按 UTF-8 限制为 1 MiB；按 UTF-16 安全切分，避免拆开代理对。
const ATTACHMENT_CHARS = 256 * 1024;
const COMPACTION_SUMMARY_BYTES = 32 * 1024;
const TRUNCATED_SUMMARY = "\n\n[摘要已截断]";
const OMITTED = "\n\n[内容已达到保留上限]";
const emptyInput = { text: "", files: [], images: [], skills: [] };
type Field = "text" | "input" | "output";
interface Overflow {
  parts: string[];
  bytes: number;
  truncated: boolean;
  structured?: boolean;
}

function prefix(value: string, end: number): string {
  const last = value.charCodeAt(end - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

function textParts(name: string, body: string) {
  const files: { name: string; text: string }[] = [];
  for (let offset = 0; offset < body.length;) {
    const text = prefix(body.slice(offset), ATTACHMENT_CHARS);
    files.push({ name: `${name}-${String(files.length + 1)}.txt`, text });
    offset += text.length;
  }
  return files;
}

/** 错误详情或大量条目元数据仍可能撑满历史行。只在实际超限时分片保留完整公开投影。 */
export async function archiveOversizedTurn(
  turn: AgentTurn,
  storage: HistoricalTaskAttachments,
  taskId: string,
): Promise<AgentTurn> {
  const attachments = await storage.prepare(taskId, {
    ...emptyInput,
    textAttachments: textParts("完整回合", JSON.stringify(turn)),
  });
  return {
    ...turn,
    error: turn.error ? prefix(turn.error, 1024) : turn.error,
    items: [
      {
        type: "message",
        id: `acp:history:${turn.id}`,
        role: "assistant",
        text: "回合超过历史大小限制，完整记录已按顺序保存为 JSON 文本附件。",
        attachments,
      },
    ],
  };
}

/** 快照预算和大正文保留预算分开；只有超出内联的内容才进入任务附件仓储。 */
export class AcpTurnContent {
  readonly #extras = new Map<string, Map<Field, Overflow>>();
  readonly #mediaMarkers = new Map<string, { offset: number; label: string }[]>();
  #text = 0;
  #thought = 0;
  #tool = 0;
  #answerBytes = 0;
  #toolBytes = 0;
  #compactionBytes = 0;
  readonly #truncatedCompactions = new Set<string>();

  resetCompactionSummary(id: string, previous: string): void {
    this.#compactionBytes -= Buffer.byteLength(previous);
    this.#truncatedCompactions.delete(id);
  }

  compactionSummary(id: string, text: string): string {
    if (this.#truncatedCompactions.has(id)) return "";
    const remaining = COMPACTION_SUMMARY_BYTES - this.#compactionBytes;
    const textBytes = Buffer.byteLength(text);
    if (!textBytes) return "";
    if (textBytes <= remaining) {
      this.#compactionBytes += textBytes;
      return text;
    }
    // 以完整 Unicode 字符截断并把提示计入字节预算。
    this.#truncatedCompactions.add(id);
    const maxBytes = remaining - Buffer.byteLength(TRUNCATED_SUMMARY);
    if (maxBytes < 0) return "";
    let used = 0;
    let end = 0;
    for (const character of text) {
      const bytes = Buffer.byteLength(character);
      if (used + bytes > maxBytes) break;
      used += bytes;
      end += character.length;
    }
    const kept = text.slice(0, end) + TRUNCATED_SUMMARY;
    this.#compactionBytes += Buffer.byteLength(kept);
    return kept;
  }

  text(id: string, delta: string, thought: boolean): string {
    const remaining = thought ? THOUGHT_INLINE - this.#thought : TEXT_INLINE - this.#text;
    const escaped = Buffer.byteLength(JSON.stringify(delta)) - 2;
    const visible =
      escaped <= remaining && !this.#extras.has(id)
        ? delta
        : remaining > 6 && !this.#extras.has(id)
          ? prefix(delta, Math.floor(remaining / 6))
          : "";
    const bytes = visible === delta ? escaped : Buffer.byteLength(JSON.stringify(visible)) - 2;
    if (thought) {
      this.#thought += bytes;
      if (visible !== delta && remaining >= 0) {
        this.#thought = THOUGHT_INLINE + 1;
        return visible + OMITTED;
      }
    } else {
      this.#text += bytes;
      if (visible !== delta) this.#retain(id, "text", delta.slice(visible.length));
    }
    return visible;
  }

  replaceText(id: string, previous: string, value: string, thought: boolean): string {
    const bytes = Buffer.byteLength(JSON.stringify(previous)) - 2;
    if (thought) this.#thought = Math.max(0, this.#thought - bytes);
    else this.#text = Math.max(0, this.#text - bytes);
    const fields = this.#extras.get(id);
    const old = fields?.get("text");
    if (old) {
      this.#answerBytes -= old.bytes;
      fields?.delete("text");
      if (!fields?.size) this.#extras.delete(id);
    }
    return this.text(id, value, thought);
  }

  tool(
    id: string,
    field: "input" | "output",
    value: unknown,
    previous: unknown,
    storeOnly = false,
  ): unknown {
    const fields = this.#extras.get(id);
    const old = fields?.get(field);
    if (old) {
      this.#toolBytes -= old.bytes;
      fields?.delete(field);
      if (!fields?.size) this.#extras.delete(id);
    }
    if (previous !== undefined) this.#tool -= Buffer.byteLength(JSON.stringify(previous));
    const json = JSON.stringify(value);
    const bytes = Buffer.byteLength(json);
    if (!storeOnly && bytes <= TOOL_FIELD_INLINE && this.#tool + bytes <= TOOL_INLINE) {
      this.#tool += bytes;
      return value;
    }
    const body = typeof value === "string" ? value : json;
    this.#retain(id, field, body).structured = typeof value !== "string";
    const preview = !storeOnly && this.#tool + 1_600 <= TOOL_INLINE ? prefix(body, 256) : "";
    const label = preview ? preview + "\n…" : "…";
    this.#tool += Buffer.byteLength(JSON.stringify(label));
    return label;
  }

  #retain(id: string, field: Field, value: string) {
    const fields = this.#extras.get(id) ?? new Map<Field, Overflow>();
    this.#extras.set(id, fields);
    const entry = fields.get(field) ?? { parts: [], bytes: 0, truncated: false };
    fields.set(field, entry);
    if (entry.truncated) return entry;
    const remaining =
      field === "text" ? ANSWER_OVERFLOW - this.#answerBytes : TOOL_OVERFLOW - this.#toolBytes;
    const kept =
      Buffer.byteLength(value) <= remaining ? value : prefix(value, Math.floor(remaining / 4));
    const bytes = Buffer.byteLength(kept);
    if (kept) {
      // 合并小增量，避免把数百万个 token 片段保留成独立数组槽位。
      const index = entry.parts.length - 1;
      const previous = entry.parts[index];
      if (previous !== undefined && previous.length + kept.length <= 64 * 1024)
        entry.parts[index] = previous + kept;
      else entry.parts.push(kept);
    }
    entry.bytes += bytes;
    entry.truncated = kept !== value;
    if (field === "text") this.#answerBytes += bytes;
    else this.#toolBytes += bytes;
    return entry;
  }

  get hasMedia(): boolean {
    return this.#mediaMarkers.size > 0;
  }

  markMedia(id: string, visibleLength: number, label: string): void {
    const overflowLength =
      this.#extras
        .get(id)
        ?.get("text")
        ?.parts.reduce((length, part) => length + part.length, 0) ?? 0;
    const markers = this.#mediaMarkers.get(id) ?? [];
    markers.push({ offset: visibleLength + overflowLength, label });
    this.#mediaMarkers.set(id, markers);
  }

  fingerprint(turn: AgentTurn, userText?: string, legacy = false): string {
    if (!this.#extras.size && !this.hasMedia) return replayFingerprint(turn, userText);
    // 用完整的规范投影匹配旧回合，不把预览切点、实时分块或本机附件 ID 算入身份。
    const restore = (entry: Overflow) => {
      const text = entry.parts.join("");
      if (entry.truncated) return text + OMITTED;
      return entry.structured ? (JSON.parse(text) as unknown) : text;
    };
    const items = turn.items.map((item) => {
      const fields = this.#extras.get(item.id);
      if (item.type === "message") {
        const overflow = fields?.get("text");
        const markers =
          legacy || item.role === "user" ? this.#mediaMarkers.get(item.id) : undefined;
        if (!overflow && !markers) return item;
        let text = item.text + (overflow ? String(restore(overflow)) : "");
        if (markers) {
          // 保留历史记录和原始发送正文的匹配锚点；这些标签仅参与哈希计算。
          let previousOffset = 0;
          const parts = markers.map(({ offset, label }) => {
            const part = text.slice(previousOffset, offset) + label;
            previousOffset = offset;
            return part;
          });
          text = parts.join("") + text.slice(previousOffset);
        }
        return { ...item, text };
      }
      if (item.type !== "tool" || !fields) return item;
      const input = fields.get("input"),
        output = fields.get("output");
      return {
        ...item,
        ...(input ? { input: restore(input) } : {}),
        ...(output ? { output: restore(output) } : {}),
      };
    });
    return replayFingerprint({ ...turn, items }, userText, !legacy);
  }

  async materialize(
    turn: AgentTurn,
    storage: HistoricalTaskAttachments,
    taskId: string,
  ): Promise<AgentTurn> {
    // 首发与后续引导共享用户正文预算。普通短消息按 JSON 最坏转义长度判断，
    // 只有可能超限的回合才精确计量，实时展示、原生发送和回放指纹仍使用完整正文。
    let userChars = 0;
    for (const item of turn.items) {
      if (item.type === "message" && item.role === "user") userChars += item.text.length;
    }
    const checkUsers = userChars * 6 > TEXT_INLINE;
    if (
      !checkUsers &&
      !this.#extras.size &&
      !turn.items.some((item) => item.type === "tool" && item.liveOutputId)
    )
      return turn;
    let userBytes = 0;
    const items: AgentItem[] = [];
    for (const original of turn.items) {
      const item =
        original.type === "tool" && original.liveOutputId
          ? (({ liveOutputId: _id, ...rest }) => rest)(original)
          : original;
      const fields = this.#extras.get(item.id);
      if (checkUsers && item.type === "message" && item.role === "user" && !fields) {
        const size = Buffer.byteLength(JSON.stringify(item.text)) - 2;
        if (userBytes + size > TEXT_INLINE) {
          const text = prefix(item.text, Math.min(256, Math.floor((TEXT_INLINE - userBytes) / 6)));
          userBytes += Buffer.byteLength(JSON.stringify(text)) - 2;
          // 单条输入已有 1 MiB 上限，续文单独存放，不计入回答的截断额度。
          const attachments = await storage.prepare(taskId, {
            ...emptyInput,
            textAttachments: [{ name: USER_CONTINUATION, text: item.text.slice(text.length) }],
          });
          items.push({ ...item, text, attachments: [...(item.attachments ?? []), ...attachments] });
          continue;
        }
        userBytes += size;
      }
      if (!fields || (item.type !== "message" && item.type !== "tool")) {
        items.push(item);
        continue;
      }
      const files: { name: string; text: string }[] = [];
      let truncated = false;
      for (const [field, extra] of fields) {
        const body = extra.parts.join("");
        const name = field === "text" ? "回答续文" : field === "input" ? "工具输入" : "工具输出";
        truncated ||= extra.truncated;
        files.push(...textParts(name, body));
      }
      const attachments = files.length
        ? await storage.prepare(taskId, { ...emptyInput, textAttachments: files })
        : [];
      items.push(
        item.type === "message"
          ? {
              ...item,
              text: item.text + (truncated ? OMITTED : ""),
              attachments: [...(item.attachments ?? []), ...attachments],
            }
          : {
              ...item,
              ...(truncated
                ? { output: (typeof item.output === "string" ? item.output : "") + OMITTED }
                : {}),
              outputAttachments: attachments,
            },
      );
    }
    return items.every((item, index) => item === turn.items[index]) ? turn : { ...turn, items };
  }
}
