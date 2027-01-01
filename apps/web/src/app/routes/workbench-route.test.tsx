import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

describe("Workbench 加载边界", () => {
  it("工作台背景由共同父路由持有，两个客户端均仅按需加载工作台", () => {
    const views = join(process.cwd(), "packages/workbench/src/views");
    expect(readFileSync(join(views, "workbench-router.tsx"), "utf8")).toContain(
      "<WorkbenchBackground storage={storage}>",
    );
    expect(readFileSync(join(views, "workbench-shell.tsx"), "utf8")).not.toContain(
      "WorkbenchBackground",
    );
    for (const app of ["apps/web", "desktop"]) {
      const router = readFileSync(join(process.cwd(), app, "src/app/router.tsx"), "utf8");
      expect(router).toContain('import("../features/workbench/components/workbench-shell.js")');
    }
  });

  it("工作台主界面直接加载，按需加载任务弹窗、设置和重型内容", () => {
    const layout = readFileSync(
      join(process.cwd(), "packages/workbench/src/views/workbench-shell-layout.tsx"),
      "utf8",
    );
    const dialogs = readFileSync(
      join(process.cwd(), "packages/workbench/src/views/workbench-settings-page.tsx"),
      "utf8",
    );
    const commitPanel = readFileSync(
      join(process.cwd(), "packages/workbench/src/views/commit-changes-panel.tsx"),
      "utf8",
    );
    expect(layout).toContain('import("./workbench-shell-dialogs.js")');
    expect(layout.replace("const WorkbenchShellDialogs = lazy(", "")).not.toContain("lazy(");
    expect(commitPanel).not.toContain("lazy(");
    expect(dialogs).toContain("const LazyGlobalSettingsPage = lazy");
    expect(dialogs).toContain('import("./global-settings-page.js")');

    expect(
      readFileSync(
        join(process.cwd(), "packages/workbench/src/views/lazy-message-response.tsx"),
        "utf8",
      ),
    ).toContain('import("./message-response.js")');
    expect(
      readFileSync(join(process.cwd(), "packages/workbench/src/views/code-block.tsx"), "utf8"),
    ).toContain('from "@codexly/ui/agent/code-block"');
    // 动态高亮入口由共享查看器持有，仍须阻止 Shiki 进入首屏静态依赖。
    expect(
      readFileSync(join(process.cwd(), "packages/ui/src/agent/code-tokenizer.ts"), "utf8"),
    ).toContain('import("./code-highlighter.js")');
    expect(
      readFileSync(join(process.cwd(), "packages/workbench/src/views/file-diff-panel.tsx"), "utf8"),
    ).toContain('lazy(() => import("./patch-diff-viewer.js"))');
    expect(
      readFileSync(
        join(process.cwd(), "packages/workbench/src/views/file-review-dialog.tsx"),
        "utf8",
      ),
    ).toContain('lazy(() => import("./patch-diff-viewer.js"))');
  });
});
