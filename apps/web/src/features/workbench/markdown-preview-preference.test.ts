import { describe, expect, it, vi } from "vitest";

import {
  readMarkdownPreviewPreference,
  writeMarkdownPreviewPreference,
} from "@codexly/workbench/markdown-preview-preference";

describe("Markdown preview preference", () => {
  it("defaults to raw content and restores only a valid versioned preference", () => {
    expect(readMarkdownPreviewPreference({ getItem: () => null })).toBe(false);
    expect(
      readMarkdownPreviewPreference({
        getItem: () => JSON.stringify({ preview: true, version: 1 }),
      }),
    ).toBe(true);
    expect(
      readMarkdownPreviewPreference({
        getItem: () => JSON.stringify({ preview: "yes", version: 1 }),
      }),
    ).toBe(false);
    expect(
      readMarkdownPreviewPreference({
        getItem: () => JSON.stringify({ preview: true, version: 2 }),
      }),
    ).toBe(false);
  });

  it("优先读取宿主已有设置，并保留旧浏览器中的选择", () => {
    const values = new Map([
      ["codexly:workbench:markdown-preview:v1", '{"preview":true,"version":1}'],
    ]);
    const storage = { getItem: (key: string) => values.get(key) ?? null };
    expect(readMarkdownPreviewPreference(storage)).toBe(true);
    values.set("codeagent:workbench:markdown-preview:v1", '{"preview":false,"version":1}');
    expect(readMarkdownPreviewPreference(storage)).toBe(false);
  });

  it("persists the latest user-selected mode without blocking on storage failures", () => {
    const setItem = vi.fn();

    writeMarkdownPreviewPreference(true, { setItem });
    writeMarkdownPreviewPreference(false, { setItem });

    expect(setItem).toHaveBeenNthCalledWith(
      1,
      "codeagent:workbench:markdown-preview:v1",
      JSON.stringify({ preview: true, version: 1 }),
    );
    expect(setItem).toHaveBeenNthCalledWith(
      2,
      "codeagent:workbench:markdown-preview:v1",
      JSON.stringify({ preview: false, version: 1 }),
    );
    expect(() => {
      writeMarkdownPreviewPreference(true, {
        setItem: () => {
          throw new Error("storage unavailable");
        },
      });
    }).not.toThrow();
  });
});
