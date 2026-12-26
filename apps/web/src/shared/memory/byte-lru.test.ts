import { describe, expect, it, vi } from "vitest";

import { ByteLru, estimateRetainedBytes, getUtf8ByteLength } from "./byte-lru.js";

describe("ByteLru", () => {
  it("counts UTF-8 bytes across chunks, including isolated surrogates", () => {
    for (const text of [
      "",
      "a中é🪴\ud800b\udc00",
      "x".repeat(65_535) + "🪴中\ud800",
      "中🪴\udc00".repeat(40_000),
    ]) {
      expect(getUtf8ByteLength(text)).toBe(new TextEncoder().encode(text).byteLength);
    }
  });

  it("evicts the least recently used entries by retained bytes", () => {
    const cache = new ByteLru<string, string>({
      getRetainedBytes: (_key, value) => getUtf8ByteLength(value),
      maxBytes: 6,
    });

    cache.set("first", "一");
    cache.set("second", "二");
    expect(cache.get("first")).toBe("一");

    cache.set("third", "三");

    expect(cache.peek("first")).toBe("一");
    expect(cache.peek("second")).toBeUndefined();
    expect(cache.peek("third")).toBe("三");
    expect(cache.retainedBytes).toBe(6);
  });

  it("rejects an entry larger than the entire budget", () => {
    const onEvict = vi.fn();
    const cache = new ByteLru<string, string>({
      getRetainedBytes: (_key, value) => value.length,
      maxBytes: 3,
      onEvict,
    });

    expect(cache.set("oversized", "large")).toBe(false);
    expect(cache.size).toBe(0);
    expect(onEvict).not.toHaveBeenCalled();
  });
});

describe("estimateRetainedBytes", () => {
  it("keeps exact estimates within budget, including repeated objects and cycles", () => {
    const shared = { text: "中文".repeat(60) };
    const items: unknown[] = [shared, shared];
    items.push(items);
    const bytes = estimateRetainedBytes(items);
    expect(estimateRetainedBytes(items, bytes)).toBe(bytes);
    expect(estimateRetainedBytes(items, bytes - 1)).toBeGreaterThan(bytes - 1);
    expect(estimateRetainedBytes(items, 64)).toBeGreaterThan(64);
  });

  it("counts UTF-8 strings and shared object references without recursion loops", () => {
    const sharedValue = { text: "中文" };
    const value = { first: sharedValue, second: sharedValue };

    expect(getUtf8ByteLength("中文")).toBe(6);
    expect(estimateRetainedBytes(value)).toBeGreaterThan(6);
  });
});
