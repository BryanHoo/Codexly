import { getUtf8ByteLength } from "./byte-lru.js";
import type { TaskEventItem, TaskEventTurn, TaskStoreEvent } from "./task-event-model.js";

const bytesPerToken = 4;

class TurnOutputRate {
  #estimatedBytes = 0;
  #reportedTokens = 0;
  #estimatedBytesAtReport = 0;
  #generatedMs = 0;
  #segment: { startedAt: number; lastOutputAt: number; receivedAt: number } | undefined;
  #pausedRate: number | null = null;

  append(delta: string, timestamp: number): void {
    this.#estimatedBytes += getUtf8ByteLength(delta);
    if (!Number.isFinite(timestamp)) return;

    const receivedAt = Date.now();
    if (this.#segment === undefined) {
      this.#segment = { startedAt: timestamp, lastOutputAt: timestamp, receivedAt };
    } else if (timestamp >= this.#segment.lastOutputAt) {
      this.#segment.lastOutputAt = timestamp;
      this.#segment.receivedAt = receivedAt;
    }
  }

  report(count: number): void {
    if (count === this.#reportedTokens) return;
    // 上报值覆盖此前已收到的正文，之后的正文继续估算。计数回退时使用整回合的文本估算。
    if (count < this.#reportedTokens) {
      this.#reportedTokens = 0;
      this.#estimatedBytesAtReport = 0;
    } else {
      this.#reportedTokens = count;
      this.#estimatedBytesAtReport = this.#estimatedBytes;
    }
  }

  pause(timestamp: number): void {
    const segment = this.#segment;
    if (segment === undefined) return;
    const endedAt = Number.isFinite(timestamp)
      ? Math.max(segment.lastOutputAt, timestamp)
      : segment.lastOutputAt;
    this.#generatedMs += endedAt - segment.startedAt;
    this.#segment = undefined;
    this.#pausedRate = this.#average(this.#generatedMs);
  }

  read(now: number): number | null {
    const segment = this.#segment;
    if (segment === undefined) return this.#pausedRate;
    // 已收到的分块使用服务端相对时间，页内时钟只补齐最后一包至今的时间。
    const elapsed =
      segment.lastOutputAt - segment.startedAt + Math.max(0, now - segment.receivedAt);
    return this.#average(this.#generatedMs + elapsed);
  }

  #average(durationMs: number): number | null {
    const estimatedTokens = Math.ceil(
      (this.#estimatedBytes - this.#estimatedBytesAtReport) / bytesPerToken,
    );
    const tokens = this.#reportedTokens + estimatedTokens;
    return tokens > 0 && Number.isFinite(durationMs) && durationMs >= 1_000
      ? (tokens * 1_000) / durationMs
      : null;
  }
}

function isBackgroundItem(itemId: string): boolean {
  return itemId.startsWith("acp:child:") || itemId.startsWith("acp:delegation:");
}

export class TurnOutputRates {
  readonly #rates = new Map<string, TurnOutputRate>();

  record(
    event: TaskStoreEvent<TaskEventItem>,
    turns: Readonly<Record<string, TaskEventTurn>>,
  ): void {
    const { turnId } = event;
    if (turnId === undefined) return;
    if (turns[turnId]?.status !== "running") {
      this.#rates.delete(turnId);
      return;
    }
    if (
      (event.type === "item.started" &&
        (event.payload.item.type === "tool" || event.payload.item.type === "command") &&
        !isBackgroundItem(event.itemId)) ||
      (event.type === "pending_request.created" &&
        event.itemId !== undefined &&
        !isBackgroundItem(event.itemId))
    ) {
      // 工具和审批的结束只表示等待解除。下一次前台输出才开始累计新的生成时间。
      const rate = this.#rates.get(turnId);
      if (rate !== undefined) rate.pause(Date.parse(event.timestamp ?? ""));
      return;
    }
    if (event.type === "usage.updated") {
      const { outputTokens } = event.payload;
      if (outputTokens !== undefined) this.#rateFor(turnId).report(outputTokens);
      return;
    }
    if (event.type !== "message.delta" && event.type !== "reasoning.delta") return;
    const { itemId, payload } = event;
    // 只计量前台模型输出，过滤用户回显、子会话和会话间消息。
    if (
      typeof payload.delta !== "string" ||
      payload.delta.length === 0 ||
      itemId.startsWith("acp:message:user:") ||
      isBackgroundItem(itemId)
    )
      return;

    this.#rateFor(turnId).append(payload.delta, Date.parse(event.timestamp ?? ""));
  }

  read(turnId: string, now = Date.now()): number | null {
    return this.#rates.get(turnId)?.read(now) ?? null;
  }

  clear(): void {
    this.#rates.clear();
  }

  retainRunning(turns: Readonly<Record<string, TaskEventTurn>>): void {
    for (const turnId of this.#rates.keys()) {
      if (turns[turnId]?.status !== "running") this.#rates.delete(turnId);
    }
  }

  #rateFor(turnId: string): TurnOutputRate {
    let rate = this.#rates.get(turnId);
    if (rate === undefined) {
      rate = new TurnOutputRate();
      this.#rates.set(turnId, rate);
    }
    return rate;
  }
}
