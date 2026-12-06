import { randomUUID } from "node:crypto";
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import type { AcpTurnContent } from "./turn-content.js";

export const commandOutputDelta = "codexly.dev/commandOutputDelta";
const commandOutputEnabled = "codexly.dev/commandOutput";
const maxBytes = 128 * 1024;
const maxStreams = 128;
const maxReaders = 16;

class CommandOutput {
  text = "";
  bytes = 0;
  done = false;
  truncated = false;
  readonly readers = new Set<() => void>();
  timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly projectId: string,
    readonly taskId: string,
  ) {}

  append(delta: string) {
    if (this.done || this.truncated || !delta) return;
    const bytes = Buffer.byteLength(delta);
    if (this.bytes + bytes > maxBytes) {
      // 保留完整 Unicode 字符和明确的截断标记。超出预算后的数据直接丢弃。
      let end = 0;
      for (const character of delta) {
        const length = Buffer.byteLength(character);
        if (this.bytes + length > maxBytes) break;
        this.bytes += length;
        end += character.length;
      }
      this.text += delta.slice(0, end) + "\n[命令输出已达到保留上限]";
      this.truncated = true;
    } else {
      this.text += delta;
      this.bytes += bytes;
    }
    // 只有展开的读者才调度唤醒，合并高频 stdout 片段。
    if (this.readers.size && !this.timer) {
      this.timer = setTimeout(() => {
        this.wake();
      }, 32);
    }
  }

  wake() {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const reader of this.readers) reader();
  }

  finish() {
    this.done = true;
    this.wake();
  }
}

/** 宿主内独立的有界缓冲区。项目事件只保留工具状态和应用生成的引用。 */
export class AcpCommandOutputHub {
  readonly #streams = new Map<string, CommandOutput>();
  #readers = 0;

  forTask(projectId: string, taskId: string) {
    return new AcpTurnCommandOutput(() => {
      if (this.#streams.size >= maxStreams) {
        const completed = [...this.#streams].find(([, stream]) => stream.done);
        if (!completed) return undefined;
        this.#streams.delete(completed[0]);
      }
      const id = randomUUID();
      const stream = new CommandOutput(projectId, taskId);
      this.#streams.set(id, stream);
      return { id, stream };
    });
  }

  async read(projectId: string, taskId: string, id: string, cursor: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const stream = this.#streams.get(id);
    if (
      stream?.projectId !== projectId ||
      stream.taskId !== taskId ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      cursor > stream.text.length
    )
      return undefined;
    if (cursor === stream.text.length && !stream.done) {
      if (this.#readers >= maxReaders) throw new Error("ACP 命令输出订阅已达到上限");
      this.#readers++;
      try {
        await new Promise<void>((resolve, reject) => {
          const release = () => {
            clearTimeout(timer);
            stream.readers.delete(wake);
            signal.removeEventListener("abort", abort);
          };
          const wake = () => {
            release();
            resolve();
          };
          const abort = () => {
            release();
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException("Aborted", "AbortError"),
            );
          };
          const timer = setTimeout(wake, 1_000);
          stream.readers.add(wake);
          signal.addEventListener("abort", abort, { once: true });
        });
      } finally {
        this.#readers--;
      }
    }
    if (this.#streams.get(id) !== stream) return undefined;
    return { text: stream.text.slice(cursor), cursor: stream.text.length, done: stream.done };
  }

  release(projectId?: string, taskId?: string) {
    for (const [id, stream] of this.#streams) {
      if ((projectId && stream.projectId !== projectId) || (taskId && stream.taskId !== taskId))
        continue;
      // 从索引撤销后，已有读者也不能带出任务删除时遗留的正文。
      this.#streams.delete(id);
      stream.finish();
    }
  }
}

export class AcpTurnCommandOutput {
  readonly #tools = new Map<string, { id: string; stream: CommandOutput }>();
  constructor(readonly create: () => { id: string; stream: CommandOutput } | undefined) {}

  append(itemId: string, text: unknown) {
    if (typeof text === "string") this.#tools.get(itemId)?.stream.append(text);
  }

  tool(itemId: string, update: ToolCallUpdate, completed: boolean, content: AcpTurnContent) {
    let entry = this.#tools.get(itemId);
    if (
      !entry &&
      !completed &&
      update.kind === "execute" &&
      update._meta?.[commandOutputEnabled] === true
    ) {
      entry = this.create();
      if (entry) this.#tools.set(itemId, entry);
    }
    if (!entry) return undefined;
    // 支持只在结束时返回日志的 Agent。已有增量时保留同一份正文，避免重复追加。
    if (completed && !entry.stream.text && typeof update.rawOutput === "string") {
      entry.stream.append(update.rawOutput);
    }
    return {
      liveOutputId: entry.id,
      ...(completed ? this.finish(itemId, content) : {}),
    };
  }

  finish(itemId: string, content: AcpTurnContent) {
    const stream = this.#tools.get(itemId)?.stream;
    if (!stream || stream.done) return {};
    stream.finish();
    return stream.text
      ? { output: content.tool(itemId, "output", stream.text, undefined, true) }
      : {};
  }
}
