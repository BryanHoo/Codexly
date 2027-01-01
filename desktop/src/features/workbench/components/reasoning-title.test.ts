import { describe, expect, it } from "vitest";

import { getReasoningTitle } from "@codexly/workbench/reasoning-markdown-title";

describe("getReasoningTitle", () => {
  it("uses the first nonempty line without Markdown markup", () => {
    expect(getReasoningTitle("\n## **检查** [文件](https://example.com) `src/a.ts`\n下一行", true))
      .toBe("检查 文件 src/a.ts");
  });

  it("returns an empty title for the localized fallback", () => {
    expect(getReasoningTitle("  \n", true)).toBe("");
  });

  it("keeps underscores in identifiers", () => {
    expect(getReasoningTitle("**检查** `file_name.ts`", true)).toBe("检查 file_name.ts");
    expect(getReasoningTitle("***核对*** file_name.ts", true)).toBe("核对 file_name.ts");
  });
});
