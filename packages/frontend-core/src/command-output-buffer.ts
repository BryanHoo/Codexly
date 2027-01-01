interface AgentCommandOutputOmission {
  bytes: number;
  lines: number;
}

interface TextChunk {
  id: number;
  text: string;
}

interface ChunkedText {
  chunks: readonly TextChunk[];
  materialize: () => string;
  startIndex: number;
  version: number;
}

const DEFAULT_MAX_BYTES = 1_048_576;
const DEFAULT_MAX_LINES = 10_000;
const MAX_CHUNK_BYTES = 16 * 1_024;
const MAX_CHUNK_LINES = 256;

// 每块来自已解码的 JS 正文，块首 U+FEFF 也是内容，不能按文件的 BOM 吞掉。
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const textEncoder = new TextEncoder();

class RetainedTextChunk implements TextChunk {
  public readonly id: number;
  public readonly encodedValue: Uint8Array;
  public readonly newlineCount: number;
  public readonly mergeLevel: number;
  #text: string | undefined;

  public constructor(id: number, encodedValue: Uint8Array, newlineCount: number, mergeLevel = 0) {
    this.id = id;
    this.encodedValue = encodedValue;
    this.newlineCount = newlineCount;
    this.mergeLevel = mergeLevel;
  }

  public get byteLength(): number {
    return this.encodedValue.byteLength;
  }

  // 合并、裁剪和折叠展示只需要字节。展开终端或读取全文时才解码保留下来的分块。
  public get text(): string {
    this.#text ??= textDecoder.decode(this.encodedValue);
    return this.#text;
  }
}

export interface CommandOutputView extends ChunkedText {
  hasOutput: boolean;
  outputBytes: number;
  outputLines: number;
  outputOmitted: AgentCommandOutputOmission;
}

export class CommandOutputBuffer {
  readonly #headByteLimit: number;
  readonly #headNewlineLimit: number;
  readonly #materialize = () => this.materialize();
  readonly #tailByteLimit: number;
  readonly #tailNewlineLimit: number;
  #headBytes = 0;
  #headChunks: RetainedTextChunk[] = [];
  #headClosed = false;
  #headNewlines = 0;
  #hasOutput = false;
  #materializedOutput: string | undefined;
  #nextChunkId = 1;
  #outputOmitted: AgentCommandOutputOmission = { bytes: 0, lines: 0 };
  #tailBytes = 0;
  #tailChunks: RetainedTextChunk[] = [];
  #tailNewlines = 0;
  #version = 0;
  #viewChunks: readonly RetainedTextChunk[] | undefined;

  public constructor(
    output: string | undefined,
    outputOmitted: AgentCommandOutputOmission,
    options: Readonly<{ maxBytes?: number; maxLines?: number }> = {},
  ) {
    const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
    const maxLines = Math.max(1, Math.floor(options.maxLines ?? DEFAULT_MAX_LINES));
    // 最后一行不需要换行符。单行预算也要保留首尾，但不能留下中间的换行。
    const headLines = Math.min(maxLines - 1, Math.ceil(maxLines / 2));
    this.#headByteLimit = Math.ceil(maxBytes / 2);
    this.#tailByteLimit = maxBytes - this.#headByteLimit;
    this.#headNewlineLimit = headLines;
    this.#tailNewlineLimit = maxLines - 1 - headLines;
    this.replace(output, outputOmitted);
  }

  public append(delta: string): void {
    this.#hasOutput = true;
    this.#appendEncoded(textEncoder.encode(delta));
    this.#invalidate();
  }

  #invalidate(): void {
    // 旧视图仍由正在显示它的调用方持有，缓冲区自身只缓存当前版本。
    this.#viewChunks = undefined;
    this.#materializedOutput = undefined;
    this.#version += 1;
  }

  public getView(): CommandOutputView {
    return {
      chunks: this.#readChunks(),
      hasOutput: this.#hasOutput,
      materialize: this.#materialize,
      outputBytes: this.#headBytes + this.#tailBytes,
      outputLines: this.#headNewlines + this.#tailNewlines,
      outputOmitted: this.#outputOmitted,
      startIndex: 0,
      version: this.#version,
    };
  }

  public materialize(): string {
    this.#materializedOutput ??= this.#readChunks()
      .map((chunk) => chunk.text)
      .join("");
    return this.#materializedOutput;
  }

  public replace(output: string | undefined, outputOmitted: AgentCommandOutputOmission): void {
    this.#headBytes = 0;
    this.#headChunks = [];
    this.#headClosed = false;
    this.#headNewlines = 0;
    this.#hasOutput = output !== undefined;
    this.#outputOmitted = outputOmitted;
    this.#tailBytes = 0;
    this.#tailChunks = [];
    this.#tailNewlines = 0;
    if (output !== undefined && output.length > 0) this.#appendEncoded(textEncoder.encode(output));
    this.#invalidate();
  }

  #appendEncoded(encodedValue: Uint8Array): void {
    let start = 0;
    while (start < encodedValue.length) {
      const head = !this.#headClosed;
      const bytes = head
        ? Math.min(MAX_CHUNK_BYTES, this.#headByteLimit - this.#headBytes)
        : MAX_CHUNK_BYTES;
      const lines = head
        ? Math.min(MAX_CHUNK_LINES, this.#headNewlineLimit - this.#headNewlines)
        : MAX_CHUNK_LINES;
      let end = Math.min(start + bytes, encodedValue.length);
      // TextEncoder 已保证输入合法。只在截断处回退到码点边界，块内无需逐字符解码。
      while (end > start && ((encodedValue[end] ?? 0) & 0xc0) === 0x80) end--;
      let newlines = 0;
      for (let cursor = start; cursor < end; cursor++) {
        if (encodedValue[cursor] !== 10) continue;
        if (lines === 0) {
          end = cursor;
          this.#headClosed = true;
          break;
        }
        if (++newlines === lines) {
          end = cursor + 1;
          break;
        }
      }
      if (head) {
        this.#headBytes += end - start;
        this.#headNewlines += newlines;
        // 头部剩余空间容不下下一个码点时，后续较短的字符也不能越过它进入头部。
        if (end === start || (newlines > 0 && this.#headNewlines === this.#headNewlineLimit)) {
          this.#headClosed = true;
        }
        if (end === start) continue;
      } else {
        this.#tailBytes += end - start;
        this.#tailNewlines += newlines;
      }
      const chunks = head ? this.#headChunks : this.#tailChunks;
      chunks.push(
        new RetainedTextChunk(this.#nextChunkId++, encodedValue.slice(start, end), newlines),
      );
      this.#mergeTailChunks(chunks);
      start = end;
    }
    this.#enforceTailLimits();
  }

  #mergeTailChunks(chunks: RetainedTextChunk[]): void {
    while (chunks.length >= 2) {
      const rightChunk = chunks.at(-1);
      const leftChunk = chunks.at(-2);
      if (
        rightChunk === undefined ||
        leftChunk?.mergeLevel !== rightChunk.mergeLevel ||
        leftChunk.byteLength + rightChunk.byteLength > MAX_CHUNK_BYTES ||
        leftChunk.newlineCount + rightChunk.newlineCount > MAX_CHUNK_LINES
      ) {
        return;
      }
      const encodedValue = new Uint8Array(leftChunk.byteLength + rightChunk.byteLength);
      encodedValue.set(leftChunk.encodedValue);
      encodedValue.set(rightChunk.encodedValue, leftChunk.byteLength);
      chunks.splice(
        -2,
        2,
        new RetainedTextChunk(
          this.#nextChunkId++,
          encodedValue,
          leftChunk.newlineCount + rightChunk.newlineCount,
          leftChunk.mergeLevel + 1,
        ),
      );
    }
  }

  #enforceTailLimits(): void {
    let removed = 0;
    while (this.#tailBytes > this.#tailByteLimit || this.#tailNewlines > this.#tailNewlineLimit) {
      const chunk = this.#tailChunks[removed];
      if (chunk === undefined) break;
      const cut = findEvictionLength(
        chunk,
        this.#tailBytes - this.#tailByteLimit,
        this.#tailNewlines - this.#tailNewlineLimit,
      );
      this.#tailBytes -= cut.bytes;
      this.#tailNewlines -= cut.newlines;
      this.#outputOmitted = {
        bytes: this.#outputOmitted.bytes + cut.bytes,
        lines: this.#outputOmitted.lines + cut.newlines,
      };
      if (cut.bytes === chunk.byteLength) {
        removed += 1;
      } else {
        this.#tailChunks[removed] = new RetainedTextChunk(
          this.#nextChunkId++,
          chunk.encodedValue.slice(cut.bytes),
          chunk.newlineCount - cut.newlines,
        );
      }
    }

    // 每批最多裁一次。命令可能随时结束，不能等下一批输出才释放已省略的文本和字节。
    if (removed > 0) this.#tailChunks = this.#tailChunks.slice(removed);
  }

  #readChunks(): readonly RetainedTextChunk[] {
    this.#viewChunks ??= this.#headChunks.concat(this.#tailChunks);
    return this.#viewChunks;
  }
}

function findEvictionLength(
  chunk: RetainedTextChunk,
  minimumBytes: number,
  minimumNewlines: number,
): Readonly<{ bytes: number; newlines: number }> {
  // 整块淘汰直接复用统计，只在最后一块定位截断点，跳过 UTF-8 续字节。
  if (minimumBytes >= chunk.byteLength || minimumNewlines > chunk.newlineCount) {
    return { bytes: chunk.byteLength, newlines: chunk.newlineCount };
  }
  let bytes = 0;
  let newlines = 0;
  while (bytes < minimumBytes || newlines < minimumNewlines) {
    if (chunk.encodedValue[bytes++] === 10) newlines++;
  }
  while (((chunk.encodedValue[bytes] ?? 0) & 0xc0) === 0x80) bytes++;
  return { bytes, newlines };
}
