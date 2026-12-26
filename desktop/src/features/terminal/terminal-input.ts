import { TERMINAL_LIMITS } from "../../protocol/project-terminal.js";

type InputChunk = {
  text: string;
  offset: number;
  binary: boolean;
  bracketed: boolean;
  interrupt: boolean;
};

export class TerminalInput {
  private readonly encoder = new TextEncoder();
  private queue: InputChunk[] = [];
  private bracketedActive = false;
  private sequence = 0n;
  private sending = false;
  private disposed = false;
  private epoch = 0;
  private cancelDelay: (() => void) | undefined;
  private readonly write: (sequence: bigint, bytes: Uint8Array) => Promise<void>;
  private readonly fail: (error: Error) => void;

  constructor(
    write: (sequence: bigint, bytes: Uint8Array) => Promise<void>,
    fail: (error: Error) => void,
  ) {
    this.write = write;
    this.fail = fail;
  }

  get pending(): boolean {
    return this.queue.length > 0;
  }

  send(text: string): void {
    this.enqueue(text, false);
  }

  sendBinary(text: string): void {
    this.enqueue(text, true);
  }

  private enqueue(text: string, binary: boolean): void {
    if (this.disposed || !text.length) return;
    const interrupt = !binary && text === "\x03";
    if (interrupt) {
      // 已交给 native 的分块不能撤回，Ctrl+C 只清除尚未发送的内容。
      this.epoch += 1;
      this.cancelDelay?.();
      this.queue = [];
    }
    const bracketed = !binary && text.startsWith("\x1b[200~") && text.endsWith("\x1b[201~");
    this.queue.push({ text, binary, bracketed, interrupt, offset: 0 });
    if (!this.sending) void this.flush();
  }

  private next(input: InputChunk): Uint8Array {
    const { text, offset } = input;
    if (input.interrupt && this.bracketedActive) {
      input.offset++;
      return this.encoder.encode("\x1b[201~\x03");
    }
    const block = TERMINAL_LIMITS.blockBytes;
    if (input.binary) {
      input.offset = Math.min(text.length, offset + block);
      return Uint8Array.from(text.slice(offset, input.offset), (character) =>
        character.charCodeAt(0),
      );
    }
    // 只编码即将写入的块。额外一个码元让 encodeInto 在完整码点边界停止。
    if (text.length - offset <= block / 3) {
      input.offset = text.length;
      return this.encoder.encode(text.slice(offset));
    }
    const bytes = new Uint8Array(block);
    const { read, written } = this.encoder.encodeInto(
      text.slice(offset, offset + block + 1),
      bytes,
    );
    input.offset += read;
    // 结束标记不能分拆，否则在两块间中断时 shell 会收到半个标记。
    const partial =
      input.bracketed && input.offset < text.length
        ? Math.max(0, input.offset - (text.length - 6))
        : 0;
    input.offset -= partial;
    return bytes.subarray(0, written - partial);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelDelay?.();
    this.queue = [];
  }

  private async flush(): Promise<void> {
    this.sending = true;
    try {
      while (!this.disposed) {
        const chunk = this.queue[0];
        if (chunk === undefined) break;
        // 等前一块的接受结果确定后，再决定是否补 paste 结束标记；不能猜测在途块的状态。
        const first = chunk.offset === 0;
        const bytes = this.next(chunk);
        const last = chunk.offset === chunk.text.length;
        const epoch = this.epoch;
        for (let delay = 8; ; delay = Math.min(delay * 2, 256)) {
          try {
            await this.write(this.sequence + 1n, bytes);
            this.sequence += 1n;
            if (first && chunk.bracketed) this.bracketedActive = true;
            if ((last && chunk.bracketed) || chunk.interrupt) this.bracketedActive = false;
            break;
          } catch (error) {
            const full =
              error !== null &&
              typeof error === "object" &&
              "code" in error &&
              error.code === "TERMINAL_INPUT_QUEUE_FULL";
            if (!full) throw error;
            if (this.disposed || epoch !== this.epoch) break;
            // 仅队列明确拒绝时重试同一序号。长时间繁忙逐步退避，Ctrl+C 或关闭会立即唤醒等待。
            await this.waitForCapacity(delay);
            if (this.disposed || epoch !== this.epoch) break;
          }
        }
        if (last && this.queue[0] === chunk) this.queue.shift();
      }
    } catch (error) {
      // 关闭会话后，在途 IPC 的拒绝已不再代表有效输入失败。
      if (this.disposed) return;
      this.dispose();
      this.fail(error instanceof Error ? error : new Error("TERMINAL_STREAM_INVALID"));
    } finally {
      this.sending = false;
    }
  }

  private waitForCapacity(delay: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.cancelDelay = undefined;
        resolve();
      };
      const timer = setTimeout(finish, delay);
      this.cancelDelay = finish;
    });
  }
}
