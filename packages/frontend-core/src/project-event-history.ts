import type { AgentEvent } from "@codexly/protocol";

type SequencedEvent = Readonly<{ sequence: number }>;

type Entry<Event> = Readonly<{ event: Event; retainedBytes: number }>;

export class ProjectEventHistory<Event extends SequencedEvent> {
  #count = 0;
  readonly #entries: (Entry<Event> | undefined)[];
  readonly #estimateBytes: (event: Event) => number;
  #floorSequence = 0;
  #latestSequence: number | undefined = 0;
  readonly #maxBytes: number;
  readonly #maxEvents: number;
  #retainedBytes = 0;
  #start = 0;

  public constructor(
    options: Readonly<{
      estimateBytes: (event: Event) => number;
      maxBytes: number;
      maxEvents: number;
    }>,
  ) {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
      throw new RangeError("Project Event history maxBytes must be non-negative");
    }
    if (!Number.isSafeInteger(options.maxEvents) || options.maxEvents < 0) {
      throw new RangeError("Project Event history maxEvents must be non-negative");
    }
    this.#estimateBytes = options.estimateBytes;
    this.#maxBytes = options.maxBytes;
    this.#maxEvents = options.maxEvents;
    this.#entries = new Array<Entry<Event> | undefined>(options.maxEvents);
  }

  public get floorSequence(): number {
    return this.#floorSequence;
  }

  public canReplay(
    checkpoint: Readonly<{ sessionId: string; sequence: number }>,
    sessionId: string | undefined,
    latestSequence: number,
  ): boolean {
    // 只有同一运行时且所需事件仍完整保留时，才能用增量替代快照恢复。
    return (
      checkpoint.sessionId === sessionId &&
      !(checkpoint.sequence < this.#floorSequence && checkpoint.sequence < latestSequence)
    );
  }

  public append(event: Event): void {
    const retainedBytes = this.#estimateBytes(event);
    if (retainedBytes > this.#maxBytes || this.#maxEvents === 0) {
      this.reset(event.sequence);
      return;
    }
    // SDK 按递增整数交付事件。其他调用方若传入重复或乱序序号，本轮退回完整过滤。
    if (this.#latestSequence !== undefined) {
      this.#latestSequence =
        Number.isSafeInteger(event.sequence) && event.sequence > this.#latestSequence
          ? event.sequence
          : undefined;
    }
    if (this.#count === this.#maxEvents) this.#evictOldest();
    this.#entries[(this.#start + this.#count) % this.#maxEvents] = { event, retainedBytes };
    this.#count += 1;
    this.#retainedBytes += retainedBytes;
    while (this.#retainedBytes > this.#maxBytes) this.#evictOldest();
  }

  public forEachAfter(sequence: number, visit: (event: Event) => void): void {
    // 授权过滤可能留下空洞。末尾序号与检查点之差是待回放条数的上界，仍逐条核对候选项。
    const start =
      this.#latestSequence === undefined
        ? 0
        : Math.max(0, this.#count - (this.#latestSequence - Math.floor(sequence)));
    for (let offset = start; offset < this.#count; offset += 1) {
      const entry = this.#entries[(this.#start + offset) % this.#maxEvents];
      if (entry !== undefined && entry.event.sequence > sequence) visit(entry.event);
    }
  }

  public reset(floorSequence = this.#floorSequence): void {
    if (this.#count > 0) this.#entries.fill(undefined);
    this.#latestSequence = floorSequence;
    this.#count = 0;
    this.#floorSequence = floorSequence;
    this.#retainedBytes = 0;
    this.#start = 0;
  }

  #evictOldest(): void {
    const entry = this.#entries[this.#start];
    if (entry === undefined) return;
    this.#entries[this.#start] = undefined;
    this.#start = (this.#start + 1) % this.#maxEvents;
    this.#count -= 1;
    this.#retainedBytes -= entry.retainedBytes;
    this.#floorSequence = entry.event.sequence;
  }
}

export type DeltaEvent = Extract<AgentEvent, { payload: { delta: string } }>;

export function isDeltaEvent(
  event: Readonly<{ type: string }>,
): event is { type: DeltaEvent["type"] } {
  return (
    event.type === "message.delta" ||
    event.type === "plan.delta" ||
    event.type === "reasoning.delta" ||
    event.type === "compaction.summary_delta" ||
    event.type === "command.output_delta"
  );
}
