import { describe, expect, it, vi } from "vitest";

import { tokenizeCode } from "./code-tokenizer.js";

describe("tokenizeCode", () => {
  it("reuses recently viewed tokens and releases the cache after a minute of inactivity", async () => {
    // Shiki 首次编译 TypeScript 语法可能耗尽单行时间预算。用不同源码预热，
    // 让缓存前后的比较都在相同的语法加载状态下进行。
    await tokenizeCode("const warmup = true;", "typescript");
    const code = "const cached = true;";
    const first = await tokenizeCode(code, "typescript");
    vi.useFakeTimers({ shouldClearNativeTimers: true });
    try {
      expect(await tokenizeCode(code, "typescript")).toBe(first);
      vi.advanceTimersByTime(50_000);
      expect(await tokenizeCode(code, "typescript")).toBe(first);
      vi.advanceTimersByTime(50_000);
      expect(await tokenizeCode(code, "typescript")).toBe(first);
      vi.advanceTimersByTime(60_000);
    } finally {
      vi.useRealTimers();
    }
    const next = await tokenizeCode(code, "typescript");
    expect(next).not.toBe(first);
    expect(next).toEqual(first);
  });

  it("shares a pending highlight until the last viewer leaves", async () => {
    const code = "const shared = true;\n".repeat(80);
    const viewer = new AbortController();
    const leaving = tokenizeCode(code, "typescript", viewer.signal);
    const first = tokenizeCode(code, "typescript");
    const second = tokenizeCode(code, "typescript");
    viewer.abort();
    await expect(leaving).rejects.toMatchObject({ name: "AbortError" });
    expect(await first).toBe(await second);
    expect(await tokenizeCode(code, "typescript")).toBe(await first);
  });

  it("can restart a cancelled highlight immediately", async () => {
    const code = "const retry = true;";
    const viewer = new AbortController();
    const abandoned = tokenizeCode(code, "typescript", viewer.signal);
    viewer.abort();
    const retry = tokenizeCode(code, "typescript");
    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    expect(
      (await retry).lines
        .flat()
        .map((token) => token.content)
        .join(""),
    ).toBe(code);
  });
});
