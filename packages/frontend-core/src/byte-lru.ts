const textEncoder = new TextEncoder();
let utf8Scratch: Uint8Array | undefined;

const ARRAY_BASE_BYTES = 32;
const ARRAY_SLOT_BYTES = 8;
const OBJECT_BASE_BYTES = 48;
const OBJECT_PROPERTY_BYTES = 16;
const STRING_BASE_BYTES = 16;

// 只在创建缓存时读取当前客户端的粗粒度内存档位。远程手机不沿用服务器容量，
// 未公开设备内存的 WebView 仍使用原预算。调整的是上限，不预分配内存。
export function deviceCacheBudget(base: number): number {
  const memory =
    typeof navigator !== "undefined" && "deviceMemory" in navigator
      ? navigator.deviceMemory
      : undefined;
  if (typeof memory !== "number" || !Number.isFinite(memory) || memory <= 0) return base;
  if (memory <= 2) return Math.floor(base / 2);
  return memory >= 8 ? Math.floor(base * 1.5) : base;
}

export function getUtf8ByteLength(value: string): number {
  let bytes = 0;
  // 属性名和流式片段通常很短，直接计数。长文本复用固定缓冲区，避免按全文大小分配临时副本。
  if (value.length > 32) {
    utf8Scratch ??= new Uint8Array(64 * 1024);
    let offset = 0;
    while (offset < value.length) {
      // read 按 UTF-16 单元计数且不会拆开代理对，下一段从实际消费的位置继续。
      const { read, written } = textEncoder.encodeInto(value.slice(offset), utf8Scratch);
      offset += read;
      bytes += written;
    }
    return bytes;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * 以可序列化 Payload 为主体进行估算。指定预算时，确认超限就返回大于预算的值，
 * 避免切换任务时继续遍历已确定无法缓存的长历史。未传预算的运行时统计仍完整计量。
 */
export function estimateRetainedBytes(value: unknown, maxBytes = Infinity): number {
  const visitedObjects = new WeakSet<object>();

  function estimate(currentValue: unknown, remaining: number): number {
    if (currentValue === null || currentValue === undefined) {
      return 8;
    }
    if (typeof currentValue === "string") {
      // UTF-8 至少占用与 UTF-16 码元数相同的字节数。
      if (STRING_BASE_BYTES + currentValue.length > remaining) return remaining + 1;
      return STRING_BASE_BYTES + getUtf8ByteLength(currentValue);
    }
    if (typeof currentValue === "number" || typeof currentValue === "bigint") {
      return 8;
    }
    if (typeof currentValue === "boolean") {
      return 4;
    }
    if (typeof currentValue === "symbol" || typeof currentValue === "function") {
      return 16;
    }
    if (visitedObjects.has(currentValue)) {
      return 0;
    }
    visitedObjects.add(currentValue);

    if (Array.isArray(currentValue)) {
      let retainedBytes = ARRAY_BASE_BYTES + currentValue.length * ARRAY_SLOT_BYTES;
      for (let i = 0; i < currentValue.length && retainedBytes <= remaining; i++) {
        retainedBytes += estimate(currentValue[i], remaining - retainedBytes);
      }
      return retainedBytes;
    }

    let retainedBytes = OBJECT_BASE_BYTES;
    const record = currentValue as Record<string, unknown>;
    for (const propertyName of Object.keys(record)) {
      retainedBytes += OBJECT_PROPERTY_BYTES + getUtf8ByteLength(propertyName);
      if (retainedBytes > remaining) break;
      retainedBytes += estimate(record[propertyName], remaining - retainedBytes);
    }
    return retainedBytes;
  }

  return estimate(value, maxBytes);
}

type ByteLruEntry<Value> = Readonly<{
  retainedBytes: number;
  value: Value;
}>;

export type ByteLruEvictionReason = "bytes" | "entries" | "replaced";

export type ByteLruOptions<Key, Value> = Readonly<{
  getRetainedBytes: (key: Key, value: Value) => number;
  maxBytes: number;
  maxEntries?: number;
  onEvict?: (key: Key, value: Value, reason: ByteLruEvictionReason) => void;
}>;

export class ByteLru<Key, Value> {
  readonly #entries = new Map<Key, ByteLruEntry<Value>>();
  readonly #getRetainedBytes: (key: Key, value: Value) => number;
  readonly #maxBytes: number;
  readonly #maxEntries: number;
  readonly #onEvict: ByteLruOptions<Key, Value>["onEvict"];
  #retainedBytes = 0;

  public constructor(options: ByteLruOptions<Key, Value>) {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
      throw new RangeError("Byte LRU maxBytes must be a non-negative safe integer");
    }
    const maxEntries = options.maxEntries ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
      throw new RangeError("Byte LRU maxEntries must be a non-negative safe integer");
    }
    this.#getRetainedBytes = options.getRetainedBytes;
    this.#maxBytes = options.maxBytes;
    this.#maxEntries = maxEntries;
    this.#onEvict = options.onEvict;
  }

  public get retainedBytes(): number {
    return this.#retainedBytes;
  }

  public get size(): number {
    return this.#entries.size;
  }

  public delete(key: Key): boolean {
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      return false;
    }
    this.#entries.delete(key);
    this.#retainedBytes -= entry.retainedBytes;
    return true;
  }

  public get(key: Key): Value | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    // Map 的迭代顺序即 LRU 顺序，命中后移动到最新位置。
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  public peek(key: Key): Value | undefined {
    return this.#entries.get(key)?.value;
  }

  public set(key: Key, value: Value): boolean {
    const retainedBytes = this.#getRetainedBytes(key, value);
    if (!Number.isSafeInteger(retainedBytes) || retainedBytes < 0) {
      throw new RangeError("Byte LRU entry size must be a non-negative safe integer");
    }

    const previousEntry = this.#entries.get(key);
    if (previousEntry !== undefined) {
      this.#entries.delete(key);
      this.#retainedBytes -= previousEntry.retainedBytes;
      this.#onEvict?.(key, previousEntry.value, "replaced");
    }
    if (retainedBytes > this.#maxBytes || this.#maxEntries === 0) {
      return false;
    }

    this.#entries.set(key, { retainedBytes, value });
    this.#retainedBytes += retainedBytes;
    this.#evictToBudget();
    return this.#entries.has(key);
  }

  #evictToBudget(): void {
    while (this.#entries.size > this.#maxEntries || this.#retainedBytes > this.#maxBytes) {
      const oldestEntry = this.#entries.entries().next().value as
        readonly [Key, ByteLruEntry<Value>] | undefined;
      if (oldestEntry === undefined) {
        return;
      }
      const [key, entry] = oldestEntry;
      this.#entries.delete(key);
      this.#retainedBytes -= entry.retainedBytes;
      this.#onEvict?.(
        key,
        entry.value,
        this.#entries.size >= this.#maxEntries ? "entries" : "bytes",
      );
    }
  }
}
