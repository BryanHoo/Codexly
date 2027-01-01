import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { getCodeLanguage } from "@codexly/ui/agent/code-languages";
import {
  getNextSourceCursor,
  shouldLoadNextSourcePage,
} from "@codexly/frontend-core/project-source-pages";

describe("getCodeLanguage", () => {
  it.each([
    ["src/example.ts", "typescript"],
    ["src/component.TSX", "tsx"],
    ["docs/guide.md", "markdown"],
    ["config/.env", "dotenv"],
    ["assets/archive.unknown", "text"],
    ["LICENSE", "text"],
  ])("maps %s to %s", (path, expectedLanguage) => {
    expect(getCodeLanguage(path)).toBe(expectedLanguage);
  });
});

describe("project source pagination", () => {
  it("stops pagination when the server repeats a cursor", () => {
    expect(
      getNextSourceCursor({ content: "first", nextCursor: 128, path: "src/large.ts" }, 0),
    ).toBe(128);
    expect(
      getNextSourceCursor({ content: "second", nextCursor: 128, path: "src/large.ts" }, 128),
    ).toBeUndefined();
    expect(
      getNextSourceCursor({ content: "last", nextCursor: null, path: "src/large.ts" }, 128),
    ).toBeUndefined();
  });

  it("loads the next page only when vertical scrolling approaches the bottom", () => {
    expect(
      shouldLoadNextSourcePage({ clientHeight: 600, scrollHeight: 2_000, scrollTop: 950 }),
    ).toBe(false);
    expect(
      shouldLoadNextSourcePage({ clientHeight: 600, scrollHeight: 2_000, scrollTop: 1_050 }),
    ).toBe(true);
  });
});

describe("project image previews", () => {
  it("shares interactive previews across web, desktop, and wallpaper dialogs", () => {
    const messageResponseSource = readFileSync(
      new URL(
        "../../../../../../packages/workbench/src/views/message-response.tsx",
        import.meta.url,
      ),
      "utf8",
    );
    const markdownStyles = readFileSync(
      new URL("../../../../../../packages/ui/src/agent/streaming-markdown.css", import.meta.url),
      "utf8",
    );
    const messageImageSource = readFileSync(
      new URL(
        "../../../../../../packages/workbench/src/views/message-image-attachment.tsx",
        import.meta.url,
      ),
      "utf8",
    );
    const projectSource = readFileSync(
      new URL(
        "../../../../../../packages/workbench/src/views/project-source-panel.tsx",
        import.meta.url,
      ),
      "utf8",
    );

    expect(messageResponseSource).toContain("markdown-typography");
    expect(markdownStyles).toMatch(
      /\.markdown-typography img\s*\{\s*display: block;\s*max-width: 100%;\s*height: auto;\s*object-fit: contain;\s*\}/u,
    );
    const otherPreviews = [
      "../../settings/components/wallpaper-controls.tsx",
      "../../../../../../desktop/src/features/settings/components/wallpaper-controls.tsx",
    ].map((path) => readFileSync(new URL(path, import.meta.url), "utf8"));
    for (const source of [messageImageSource, projectSource, ...otherPreviews]) {
      expect(source).toContain("<ImagePreview");
    }
  });
});
