import { describe, expect, it } from "vitest";

import { tokenizeCode } from "./code-tokenizer.js";

describe("tokenizeCode", () => {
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
