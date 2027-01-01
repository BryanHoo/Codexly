import { isDeltaEvent, type DeltaEvent } from "@codexly/frontend-core/project-event-history";
import { estimateRetainedBytes, getUtf8ByteLength } from "@codexly/frontend-core/byte-lru";
import {
  stripLeadingAgentSkillReferences,
  type AgentEvent,
  type AgentItem,
  type AgentMessageAttachment,
  type AgentPromptInput,
  type AgentTurn,
} from "@codexly/protocol";
import type { ReconstructedTaskSnapshot } from "./task-store-core.js";

const MAX_BUFFERED_BYTES = 1_048_576;
const MAX_BUFFERED_EVENTS = 1_000;

// HTTP Snapshot 只含 pending；实时会话额外保留本次连接内的终态展示。
export type RuntimeTaskSnapshot = ReconstructedTaskSnapshot;

function isUserMessage(
  item: AgentItem,
): item is Extract<AgentItem, { type: "message" }> & { role: "user" } {
  return item.type === "message" && item.role === "user";
}

export function mergeSubmittedPromptIntoSnapshot<T extends RuntimeTaskSnapshot>(
  snapshot: T,
  submittedTurn: AgentTurn,
  input: Pick<AgentPromptInput, "attachments" | "skills" | "text"> &
    Readonly<{ messageAttachments?: readonly AgentMessageAttachment[] }>,
): Omit<T, "turns" | "status"> & Pick<RuntimeTaskSnapshot, "turns" | "status"> {
  const submitted = submittedTurn.items.find(isUserMessage);
  if (!submitted && !input.text && !input.skills.length && !input.attachments.length)
    return snapshot;

  const index = snapshot.turns.findIndex((turn) => turn.id === submittedTurn.id);
  const current = snapshot.turns[index] ?? submittedTurn;
  const user = current.items.find(isUserMessage);
  // 实时实体优先，其次为提交回执。二者都缺失时才创建占位，保留已到达的助手消息。
  const first: AgentItem = user ??
    submitted ?? {
      id: `submitted-user-${submittedTurn.id}`,
      type: "message",
      role: "user",
      text: input.text,
      ...(input.skills.length ? { skills: input.skills.map(({ name }) => ({ name })) } : {}),
    };
  const source = user ? current.items : [first, ...current.items];
  const items = source.map((item): AgentItem => {
    if (!isUserMessage(item)) return item;
    const text = item.skills?.length
      ? stripLeadingAgentSkillReferences(item.text, item.skills)
      : item.text;
    // 无论回执和快照谁先到，首次合并即补齐附件。原生附件只属于身份匹配的消息。
    if (item === first && !item.attachments?.length) {
      const attachments =
        submitted?.id === item.id && submitted.attachments?.length
          ? submitted.attachments
          : input.messageAttachments;
      if (attachments?.length)
        return { ...item, attachments: [...attachments], text: input.text ? text : "" };
    }
    return text === item.text ? item : { ...item, text };
  });
  const merged = items.every((item, i) => item === current.items[i])
    ? current
    : { ...current, items };
  if (index < 0) {
    return {
      ...snapshot,
      status: merged.status === "running" ? "running" : snapshot.status,
      turns: [...snapshot.turns, merged],
    };
  }
  if (merged === current) return snapshot;
  const turns = [...snapshot.turns];
  turns[index] = merged;
  return { ...snapshot, turns };
}

// 标识符可能自带冒号。与宿主一样按字段判断，推理段落也不能跨段合并。
function sameDeltaStream(previous: AgentEvent, next: DeltaEvent): previous is DeltaEvent {
  return (
    previous.type === next.type &&
    previous.sessionId === next.sessionId &&
    previous.provider === next.provider &&
    previous.taskId === next.taskId &&
    previous.turnId === next.turnId &&
    previous.itemId === next.itemId &&
    (previous.type !== "reasoning.delta" ||
      (next.type === "reasoning.delta" &&
        previous.payload.field === next.payload.field &&
        previous.payload.sectionIndex === next.payload.sectionIndex))
  );
}

export class AgentEventBuffer {
  readonly #maxBytes: number;
  readonly #maxEvents: number;
  readonly #events: { event: AgentEvent; retainedBytes: number }[] = [];
  #bufferedBytes = 0;

  public constructor(options: Readonly<{ maxBytes?: number; maxEvents?: number }> = {}) {
    this.#maxBytes = options.maxBytes ?? MAX_BUFFERED_BYTES;
    this.#maxEvents = options.maxEvents ?? MAX_BUFFERED_EVENTS;
    if (!Number.isInteger(this.#maxBytes) || this.#maxBytes <= 0) {
      throw new RangeError("Agent Event buffer maxBytes must be a positive integer");
    }
    if (!Number.isInteger(this.#maxEvents) || this.#maxEvents <= 0) {
      throw new RangeError("Agent Event buffer maxEvents must be a positive integer");
    }
  }

  public push(event: AgentEvent): boolean {
    const previous = this.#events.at(-1);
    const prior = previous?.event;
    const delta = isDeltaEvent(event);
    const merge = delta && prior !== undefined && sameDeltaStream(prior, event);
    // 详情暂停时终态、审批等也要按序保留。只合并增量，其余事件按完整负载计入预算。
    const remaining = this.#maxBytes - this.#bufferedBytes;
    const retainedBytes = delta
      ? getUtf8ByteLength(event.payload.delta)
      : estimateRetainedBytes(event, remaining);
    if (retainedBytes > remaining || (!merge && this.#events.length >= this.#maxEvents)) {
      // 超限时整批作废，调用方从权威快照恢复，不能只提交前半段。
      this.#events.length = 0;
      this.#bufferedBytes = 0;
      return false;
    }
    this.#bufferedBytes += retainedBytes;
    if (merge && previous) {
      previous.event = {
        ...event,
        payload: { ...event.payload, delta: prior.payload.delta + event.payload.delta },
      } as DeltaEvent;
      previous.retainedBytes += retainedBytes;
    } else {
      this.#events.push({ event, retainedBytes });
    }
    return true;
  }

  public drain(): AgentEvent[] {
    return this.flushThrough(Number.POSITIVE_INFINITY);
  }

  public flushThrough(sequence: number): AgentEvent[] {
    const retainedIndex = this.#events.findIndex(({ event }) => event.sequence >= sequence);
    const flushCount = retainedIndex < 0 ? this.#events.length : retainedIndex;
    const flushed = this.#events.splice(0, flushCount);
    for (const entry of flushed) {
      this.#bufferedBytes -= entry.retainedBytes;
    }
    return flushed.map(({ event }) => event);
  }
}
