import { describe, expect, it, vi } from "vitest";

import {
  readFileNavigationViewPreference,
  writeFileNavigationViewPreference,
} from "@codexly/workbench/file-navigation-view-preference";

describe("file navigation view preference", () => {
  it("defaults to tree and restores only a valid versioned mode", () => {
    expect(readFileNavigationViewPreference("changes", { getItem: () => null })).toBe("tree");
    expect(
      readFileNavigationViewPreference("review", {
        getItem: () => JSON.stringify({ mode: "list", version: 1 }),
      }),
    ).toBe("list");
    expect(
      readFileNavigationViewPreference("changes", {
        getItem: () => JSON.stringify({ mode: "grid", version: 1 }),
      }),
    ).toBe("tree");
    expect(
      readFileNavigationViewPreference("review", {
        getItem: () => JSON.stringify({ mode: "list", version: 2 }),
      }),
    ).toBe("tree");
  });

  it("沿用旧浏览器的审阅方式", () => {
    expect(
      readFileNavigationViewPreference("review", {
        getItem: (key) =>
          key === "codexly:workbench:file-navigation-view:review:v1"
            ? '{"version":1,"mode":"list"}'
            : null,
      }),
    ).toBe("list");
  });

  it("persists the latest mode without blocking on storage failures", () => {
    const setItem = vi.fn();

    writeFileNavigationViewPreference("review", "list", { setItem });
    writeFileNavigationViewPreference("changes", "tree", { setItem });

    expect(setItem).toHaveBeenNthCalledWith(
      1,
      "codeagent:workbench:file-navigation-view:review:v1",
      JSON.stringify({ mode: "list", version: 1 }),
    );
    expect(setItem).toHaveBeenNthCalledWith(
      2,
      "codeagent:workbench:file-navigation-view:changes:v1",
      JSON.stringify({ mode: "tree", version: 1 }),
    );
    expect(() => {
      writeFileNavigationViewPreference("review", "list", {
        setItem: () => {
          throw new Error("storage unavailable");
        },
      });
    }).not.toThrow();
  });
});
