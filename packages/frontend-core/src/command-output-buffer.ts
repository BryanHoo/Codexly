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

const textDecoder = new TextDecoder();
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
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxLines = Math.max(1, options.maxLines ?? DEFAULT_MAX_LINES);
    const headLines = Math.ceil(maxLines / 2);
    const tailLines = maxLines - headLines;
    this.#headByteLimit = Math.ceil(maxBytes / 2);
    this.#tailByteLimit = maxBytes - this.#headByteLimit;
    this.#headNewlineLimit = headLines;
    this.#tailNewlineLimit = Math.max(0, tailLines - 1);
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
    let tailStart = 0;
    if (!this.#headClosed) {
      const headLength = findPrefixLength(
        encodedValue,
        this.#headByteLimit - this.#headBytes,
        this.#headNewlineLimit - this.#headNewlines,
      );
      if (headLength > 0) {
        const appended = this.#appendEncodedChunks(
          this.#headChunks,
          encodedValue.subarray(0, headLength),
        );
        this.#headBytes += appended.bytes;
        this.#headNewlines += appended.newlines;
      }
      tailStart = headLength;
      this.#headClosed = headLength < encodedValue.byteLength;
    }

    if (tailStart < encodedValue.byteLength) {
      const appended = this.#appendEncodedChunks(
        this.#tailChunks,
        encodedValue.subarray(tailStart),
      );
      this.#tailBytes += appended.bytes;
      this.#tailNewlines += appended.newlines;
      this.#enforceTailLimits();
    }
  }

  #appendEncodedChunks(
    chunks: RetainedTextChunk[],
    encodedValue: Uint8Array,
  ): Readonly<{ bytes: number; newlines: number }> {
    let startIndex = 0;
    let totalNewlines = 0;
    while (startIndex < encodedValue.byteLength) {
      let endIndex = startIndex;
      let newlineCount = 0;
      while (endIndex < encodedValue.byteLength) {
        const leadingByte = encodedValue[endIndex] ?? 0;
        const codePointBytes = getUtf8CodePointLength(leadingByte);
        if (endIndex > startIndex && endIndex + codePointBytes - startIndex > MAX_CHUNK_BYTES) {
          break;
        }
        endIndex += codePointBytes;
        if (leadingByte === 10) {
          newlineCount += 1;
          if (newlineCount >= MAX_CHUNK_LINES) break;
        }
      }
      const encodedChunk = encodedValue.slice(startIndex, endIndex);
      chunks.push(new RetainedTextChunk(this.#nextChunkId++, encodedChunk, newlineCount));
      totalNewlines += newlineCount;
      this.#mergeTailChunks(chunks);
      startIndex = endIndex;
    }
    return { bytes: encodedValue.byteLength, newlines: totalNewlines };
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
        chunk.encodedValue,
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

function findPrefixLength(encodedValue: Uint8Array, maxBytes: number, maxNewlines: number): number {
  let index = 0;
  let newlines = 0;
  while (index < encodedValue.byteLength) {
    if (newlines >= maxNewlines) break;
    const leadingByte = encodedValue[index] ?? 0;
    const codePointBytes = getUtf8CodePointLength(leadingByte);
    if (index + codePointBytes > maxBytes) break;
    if (leadingByte === 10 && newlines >= maxNewlines) break;
    index += codePointBytes;
    if (leadingByte === 10) newlines += 1;
  }
  return index;
}

function findEvictionLength(
  encodedValue: Uint8Array,
  minimumBytes: number,
  minimumNewlines: number,
): Readonly<{ bytes: number; newlines: number }> {
  let bytes = 0;
  let newlines = 0;
  while (bytes < encodedValue.byteLength && (bytes < minimumBytes || newlines < minimumNewlines)) {
    const leadingByte = encodedValue[bytes] ?? 0;
    bytes += getUtf8CodePointLength(leadingByte);
    if (leadingByte === 10) newlines += 1;
  }
  return { bytes, newlines };
}

function getUtf8CodePointLength(leadingByte: number): number {
  if ((leadingByte & 0x80) === 0) return 1;
  if ((leadingByte & 0xe0) === 0xc0) return 2;
  if ((leadingByte & 0xf0) === 0xe0) return 3;
  return 4;
}
