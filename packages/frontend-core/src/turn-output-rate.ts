import { getUtf8ByteLength } from "./byte-lru.js";
import type { TaskEventItem, TaskEventTurn, TaskStoreEvent } from "./task-event-model.js";

const bytesPerToken = 4;
const windowMs = 3_000;
const idleMs = 1_500;
const sampleMs = 1_000;
const smoothing = 0.4;

export type OutputRate = Readonly<{ value: number; estimated: boolean }>;
interface Sample {
  time: number;
  tokens: number;
}

class TurnOutputRate {
  // 正文按秒合并，只保留窗口内的计数，不保留文本或逐 token 时间戳。
  readonly #text: Sample[] = [];
  readonly #reports: Sample[] = [];
  #start = 0;
  #lastOutput = 0;
  #receivedAt = 0;
  #sampledThrough = 0;
  #lastReport: Sample | undefined;
  #lastReportedRateAt = -Infinity;
  #reading: OutputRate | null = null;
  #smooth = false;

  append(delta: string, timestamp: number): void {
    if (!Number.isFinite(timestamp)) return;
    if (this.#text.length && timestamp - this.#lastOutput > idleMs) this.pause(timestamp);
    if (!this.#text.length) {
      this.#start = timestamp;
      this.#sampledThrough = timestamp;
      // 首个零计数可能早于首包，不能把等待模型响应的时间算进去。
      const baseline = this.#reports.at(-1);
      if (baseline?.tokens === 0) baseline.time = timestamp;
    } else {
      timestamp = Math.max(timestamp, this.#lastOutput);
    }
    const time = this.#start + Math.floor((timestamp - this.#start) / sampleMs) * sampleMs;
    const tokens = getUtf8ByteLength(delta) / bytesPerToken;
    const last = this.#text.at(-1);
    if (last?.time === time) last.tokens += tokens;
    else {
      this.#sampleText(timestamp);
      while (this.#text[0] && this.#text[0].time <= time - windowMs) this.#text.shift();
      this.#text.push({ time, tokens });
    }
    this.#lastOutput = timestamp;
    this.#receivedAt = Date.now();
  }

  report(tokens: number, time: number): void {
    if (!Number.isFinite(time)) return;
    const previous = this.#lastReport;
    if (previous && (time < previous.time || tokens === previous.tokens)) return;
    if (previous && time - Math.max(previous.time, this.#lastOutput) > idleMs) {
      this.pause(time);
    }
    if (previous && tokens < previous.tokens) {
      this.#reports.length = 0;
      this.#lastReportedRateAt = -Infinity;
    }
    // 高频上报只保留每秒的基线，但空闲检测和计数回退要参照最新上报。
    this.#lastReport = { time, tokens };
    // 只比较同一连续输出段的累计值，避免把迟到的整回合用量当成瞬时增量。
    while (this.#reports[0] && this.#reports[0].time < time - windowMs) this.#reports.shift();
    const first = this.#reports[0];
    if (first && time - first.time >= sampleMs && time - this.#lastReportedRateAt >= sampleMs) {
      this.#publish(((tokens - first.tokens) * 1_000) / (time - first.time), false);
      this.#lastReportedRateAt = time;
    }
    const last = this.#reports.at(-1);
    if (!last || time - last.time >= sampleMs) this.#reports.push(this.#lastReport);
  }

  pause(timestamp: number): void {
    this.#sampleText(timestamp);
    this.#text.length = 0;
    this.#lastReport = undefined;
    this.#reports.length = 0;
    this.#lastReportedRateAt = -Infinity;
    this.#smooth = false;
  }

  read(now: number): OutputRate | null {
    // 服务端事件可能批量到达，客户端只补齐末包至今的时间。
    this.#sampleText(this.#lastOutput + Math.max(0, now - this.#receivedAt));
    return this.#reading;
  }

  #sampleText(time: number): void {
    const last = this.#text.at(-1);
    if (!last) return;
    // 只结算有新输出的完整采样区间。空闲时保留最近读数，避免分母持续增长。
    const end = last.time + sampleMs;
    if (time < end || end <= this.#sampledThrough) return;
    this.#sampledThrough = end;
    if (this.#lastOutput - this.#lastReportedRateAt <= idleMs) return;
    const tokens = this.#text.reduce((total, sample) => total + sample.tokens, 0);
    this.#publish((Math.ceil(tokens) * 1_000) / Math.min(windowMs, end - this.#start), true);
  }

  #publish(value: number, estimated: boolean): void {
    const previous = this.#reading;
    if (this.#smooth && previous?.estimated === estimated) {
      value = previous.value + smoothing * (value - previous.value);
    }
    if (previous?.estimated !== estimated || previous.value !== value) {
      this.#reading = { value, estimated };
    }
    this.#smooth = true;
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
        (event.payload.item.type === "tool" ||
          event.payload.item.type === "command" ||
          event.payload.item.type === "file_change") &&
        !isBackgroundItem(event.itemId)) ||
      (event.type === "pending_request.created" &&
        (event.itemId === undefined || !isBackgroundItem(event.itemId)))
    ) {
      // 工具和审批的结束只表示等待解除。下一次前台输出才开始累计新的生成时间。
      const rate = this.#rates.get(turnId);
      if (rate !== undefined) rate.pause(Date.parse(event.timestamp ?? ""));
      return;
    }
    if (event.type === "usage.updated") {
      const { outputTokens } = event.payload;
      if (outputTokens !== undefined) {
        this.#rateFor(turnId).report(outputTokens, Date.parse(event.timestamp));
      }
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

  read(turnId: string, now = Date.now()): OutputRate | null {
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
