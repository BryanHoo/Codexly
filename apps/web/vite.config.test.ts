import { describe, expect, it } from "vitest";

import webConfig, { supportedBrowserTargets } from "./vite.config.js";

describe("Web Vite browser targets", () => {
  it("proxies same-origin writes and WebSocket upgrades without changing Host", () => {
    expect(webConfig.server?.proxy?.["/v1"]).toMatchObject({
      target: "http://127.0.0.1:3210",
      changeOrigin: false,
      ws: true,
    });
  });
  it("locks the production build to the supported browser minimums", () => {
    expect(supportedBrowserTargets).toEqual(["chrome116", "firefox124", "safari17.4"]);
    expect(webConfig).toMatchObject({
      build: {
        chunkSizeWarningLimit: 700,
        emptyOutDir: true,
        manifest: true,
        target: ["chrome116", "firefox124", "safari17.4"],
      },
    });
  });

  it("keeps oversized and initial dependencies within dedicated chunk policies", () => {
    expect(webConfig).toMatchObject({
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                {
                  includeDependenciesRecursively: false,
                  name: "grammar-cpp-support",
                },
                {
                  includeDependenciesRecursively: false,
                  name: "react-runtime",
                },
                {
                  entriesAware: true,
                  includeDependenciesRecursively: true,
                  name: "scheduled-task-floating-ui",
                },
                {
                  includeDependenciesRecursively: false,
                  name: "snapshot-memory",
                },
                {
                  includeDependenciesRecursively: false,
                  maxSize: 480 * 1024,
                  name: "initial-deps",
                  tags: ["$initial"],
                },
                {
                  name: "workbench-deps",
                  includeDependenciesRecursively: true,
                  maxSize: 480 * 1024,
                },
              ],
            },
          },
        },
      },
    });

    const output = webConfig.build?.rolldownOptions?.output;
    const normalizedOutput = Array.isArray(output) ? output[0] : output;
    const codeSplitting = normalizedOutput?.codeSplitting;
    const grammarPattern =
      typeof codeSplitting === "object" ? codeSplitting.groups?.[0]?.test : undefined;
    expect(grammarPattern).toBeInstanceOf(RegExp);
    if (!(grammarPattern instanceof RegExp)) throw new TypeError("missing Grammar chunk pattern");
    expect(grammarPattern.test("/@shikijs/langs/dist/cpp-macro.mjs")).toBe(true);
    expect(grammarPattern.test("C:\\@shikijs\\langs\\dist\\regexp.mjs")).toBe(true);
    expect(grammarPattern.test("/@shikijs/langs/dist/glsl.mjs")).toBe(true);
    expect(grammarPattern.test("/@shikijs/langs/dist/cpp.mjs")).toBe(false);
    expect(grammarPattern.test("/@shikijs/langs/dist/sql.mjs")).toBe(false);

    const reactRuntimePattern =
      typeof codeSplitting === "object" ? codeSplitting.groups?.[1]?.test : undefined;
    expect(reactRuntimePattern).toBeInstanceOf(RegExp);
    if (!(reactRuntimePattern instanceof RegExp)) {
      throw new TypeError("missing React runtime chunk pattern");
    }
    expect(reactRuntimePattern.test("/node_modules/react/index.js")).toBe(true);
    expect(reactRuntimePattern.test("C:\\node_modules\\react-dom\\client.js")).toBe(true);
    expect(reactRuntimePattern.test("/node_modules/scheduler/index.js")).toBe(true);
    expect(reactRuntimePattern.test("/node_modules/react-i18next/index.js")).toBe(false);

    const floatingUiPattern =
      typeof codeSplitting === "object" ? codeSplitting.groups?.[2]?.test : undefined;
    expect(floatingUiPattern).toBeInstanceOf(RegExp);
    if (!(floatingUiPattern instanceof RegExp)) {
      throw new TypeError("missing scheduled task floating UI chunk pattern");
    }
    expect(floatingUiPattern.test("/node_modules/@floating-ui/react/dist/index.mjs")).toBe(true);
    expect(floatingUiPattern.test("/node_modules/@floating-ui/react-dom/dist/index.mjs")).toBe(
      false,
    );

    const memoryPattern =
      typeof codeSplitting === "object" ? codeSplitting.groups?.[3]?.test : undefined;
    expect(memoryPattern).toBeInstanceOf(RegExp);
    if (!(memoryPattern instanceof RegExp)) {
      throw new TypeError("missing snapshot memory chunk pattern");
    }
    expect(memoryPattern.test("/apps/web/src/shared/memory/byte-lru.ts")).toBe(true);
    expect(memoryPattern.test("C:\\apps\\web\\src\\shared\\memory\\byte-lru.ts")).toBe(true);
    expect(memoryPattern.test("/apps/web/src/app/snapshot-memory.ts")).toBe(false);
  });
});
