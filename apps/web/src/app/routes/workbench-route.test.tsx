import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const webSourceRoot = join(process.cwd(), "apps/web/src");

function readWebSource(path: string): string {
  return readFileSync(join(webSourceRoot, path), "utf8");
}

describe("Workbench 加载边界", () => {
  it("让工作台背景跨 Project 与 Task 子路由保持挂载", () => {
    const workbenchRoute = readWebSource("app/routes/workbench-route.tsx");
    const workbenchShell = readFileSync(
      join(process.cwd(), "packages/workbench/src/views/workbench-shell.tsx"),
      "utf8",
    );
    const router = readWebSource("app/router.tsx");

    expect(workbenchRoute).toContain("export const workbenchLayoutRoute = createRoute");
    expect(workbenchRoute).toContain("<WorkbenchBackground storage={browserWallpapers}>");
    expect(workbenchRoute).toContain("<WorkbenchRoute");
    expect(workbenchRoute).not.toContain("<Outlet />");
    expect(workbenchShell).not.toContain("WorkbenchBackground");
    expect(router).toContain("workbenchLayoutRoute.addChildren([");

    for (const routeFile of [
      "project-route.tsx",
      "task-board-route.tsx",
      "task-route.tsx",
      "temporary-route.tsx",
      "temporary-task-route.tsx",
    ]) {
      const source = readWebSource(`app/routes/${routeFile}`);
      expect(source).toContain("getParentRoute: () => workbenchLayoutRoute");
      expect(source).not.toContain("<WorkbenchRoute");
    }
  });

  it("让所有工作台路由复用唯一动态入口", () => {
    const workbenchRoutePath = join(webSourceRoot, "app/routes/workbench-route.tsx");
    expect(existsSync(workbenchRoutePath)).toBe(true);

    const workbenchRoute = readFileSync(workbenchRoutePath, "utf8");
    expect(workbenchRoute).toContain("export function loadWorkbenchShell()");
    expect(workbenchRoute).toContain(
      'import("../../features/workbench/components/workbench-shell.js")',
    );

    for (const routeFile of [
      "project-route.tsx",
      "task-board-route.tsx",
      "task-route.tsx",
      "temporary-route.tsx",
      "temporary-task-route.tsx",
    ]) {
      const source = readWebSource(`app/routes/${routeFile}`);
      expect(source).toContain('from "./workbench-route.js"');
      expect(source).not.toContain(".lazy(");
    }

    for (const oldRouteFile of [
      "project-route.lazy.tsx",
      "task-route.lazy.tsx",
      "temporary-route.lazy.tsx",
      "temporary-task-route.lazy.tsx",
    ]) {
      expect(existsSync(join(webSourceRoot, "app/routes", oldRouteFile))).toBe(false);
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
