import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const uiRoot = join(root, "packages/ui");
const primitives = [
  "button",
  "button-group",
  "checkbox",
  "collapsible",
  "context-menu",
  "dialog",
  "dropdown-menu",
  "input",
  "input-group",
  "select",
  "sheet",
  "textarea",
  "tooltip",
];

// 平台可以直接导入共享包。需要保留本地入口时，只允许原样转发。
function checkReExport(file: string, shared: string) {
  if (existsSync(file)) {
    expect(readFileSync(file, "utf8").trim()).toBe(`export * from "${shared}";`);
  }
}

describe("共享 UI 边界", () => {
  it("缓存策略与代码查看器只保留一份实现，平台只注入文案和兼容参数", () => {
    for (const app of ["desktop", "apps/web"]) {
      for (const [path, shared] of [
        ["shared/memory/byte-lru.ts", "@codexly/frontend-core/byte-lru"],
        ["app/snapshot-memory.ts", "@codexly/frontend-core/snapshot-memory"],
        ["shared/components/agent/code-token-cache.ts", "@codexly/ui/agent/code-token-cache"],
      ] as const) {
        checkReExport(join(root, app, "src", path), shared);
      }
      const viewer = readFileSync(
        join(root, app, "src/shared/components/agent/code-block.tsx"),
        "utf8",
      );
      expect(viewer).toContain("@codexly/ui/agent/code-block");
      expect(viewer).not.toMatch(/new CodeTokenCache|createContext|tokenizeCode/u);
      const timeline = readFileSync(
        join(root, app, "src/features/workbench/components/task-timeline-navigation.tsx"),
        "utf8",
      );
      expect(timeline).toContain("@codexly/frontend-core/timeline-navigation");
      expect(timeline).not.toContain("state.turnIds.forEach");
    }
  });

  it("两端基础控件只从独立包导出，不保留实现副本", () => {
    const manifest = JSON.parse(readFileSync(join(uiRoot, "package.json"), "utf8")) as {
      exports: Record<string, unknown>;
    };

    expect(manifest.exports["./core/*"]).toBeDefined();
    for (const name of primitives) {
      expect(existsSync(join(uiRoot, `src/core/${name}.tsx`))).toBe(true);
      for (const app of ["desktop", "apps/web"]) {
        checkReExport(
          join(root, app, `src/shared/components/core/${name}.tsx`),
          `@codexly/ui/core/${name}`,
        );
      }
    }
  });

  it("共享包不依赖平台实现，样式由两个客户端扫描", () => {
    const sources = readdirSync(join(uiRoot, "src/core"))
      .map((name) => readFileSync(join(uiRoot, "src/core", name), "utf8"))
      .join("\n");
    expect(sources).not.toMatch(/@tauri-apps|@codexly\/client|apps\/web|desktop\/src/u);
    for (const app of ["desktop", "apps/web"]) {
      const styles = readFileSync(join(root, app, "src/shared/styles/globals.css"), "utf8");
      expect(styles).toContain("@source");
      expect(styles).toContain("packages/ui/src");
    }
  });

  it("Message 展示共用实现，分支文案仍由各端提供", () => {
    expect(existsSync(join(uiRoot, "src/agent/message.tsx"))).toBe(true);
    const shared = readFileSync(join(uiRoot, "src/agent/message.tsx"), "utf8");
    expect(shared).not.toMatch(/useTranslation|@tauri-apps|@codexly\/client/u);
    for (const app of ["desktop", "apps/web"]) {
      const local = readFileSync(
        join(root, app, "src/shared/components/agent/message.tsx"),
        "utf8",
      );
      expect(local).toContain("@codexly/ui/agent/message");
      expect(local).toContain('useTranslation("conversation")');
      expect(local).not.toContain("createContext");
    }
  });

  it("两端共用补丁规范化和 Diff 渲染", () => {
    const shared = readFileSync(join(uiRoot, "src/agent/patch-diff-viewer.tsx"), "utf8");
    expect(shared).toContain("@codexly/frontend-core/file-change-patch");
    expect(shared).not.toMatch(/@tauri-apps|@codexly\/client/u);
    const web = readFileSync(
      join(root, "apps/web/src/features/diff/patch-diff-viewer.tsx"),
      "utf8",
    );
    const desktop = readFileSync(
      join(root, "desktop/src/features/diff/patch-diff-viewer.tsx"),
      "utf8",
    );
    expect(web).toContain("patch={change.diff}");
    expect(desktop).toContain("patch={change.diff}");
    expect(web).toContain("@codexly/ui/agent/patch-diff-viewer");
    expect(desktop).toContain("@codexly/ui/agent/patch-diff-viewer");
  });
});
