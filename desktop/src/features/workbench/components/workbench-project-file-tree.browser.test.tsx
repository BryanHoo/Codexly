import "../../../shared/styles/globals.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { I18nextProvider, i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import type { AgentFileChange } from "@codexly/ui/core/file-change";
import type { CodexlyFileTreeClient } from "../../projects/project-query-contracts.js";
import { WorkbenchProjectFileTree } from "@codexly/workbench/views/workbench-project-file-tree";

const change = {
  diff: "--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-old\n+new\n",
  kind: "update",
  path: "src/main.ts",
  stats: { additions: 1, removals: 1 },
} as const satisfies AgentFileChange;

function createClient(): CodexlyFileTreeClient {
  return {
    createProjectFile: vi.fn(),
    deleteProjectFile: vi.fn(),
    listProjectFiles: vi.fn().mockResolvedValue({
      entries: [{ path: change.path, type: "file" }],
      path: null,
    }),
    renameProjectFile: vi.fn(),
  };
}


function renderTree(client: CodexlyFileTreeClient, onOpenProjectFile: (path: string, change?: AgentFileChange) => void) {
  return render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nextProvider i18n={i18n}>
          <TooltipProvider>
            <div style={{ height: 400, width: 320 }}>
              <WorkbenchProjectFileTree
                client={client}
                expandedPaths={new Set()}
                fileChangesByPath={new Map([[change.path, change]])}
                onExpandedPathsChange={vi.fn()}
                onOpenProjectFile={onOpenProjectFile}
                onOpenProjectPath={vi.fn()}
                onReferenceProjectPath={vi.fn()}
                onRefreshProject={vi.fn()}
                projectId="project-a"
                projectName="Project A"
                projectOpenApps={[]}
                projectOpenPending={false}
                projectPath="/workspace/project-a"
                projectRootId="root-a"
              />
            </div>
          </TooltipProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
}

describe("WorkbenchProjectFileTree", () => {
  it("打开修改文件时进入文件预览并携带 Diff 信息", async () => {
    await i18n.changeLanguage("zh-CN");
    const onOpenProjectFile = vi.fn();
    const screen = await renderTree(createClient(), onOpenProjectFile);

    const file = screen.getByRole("treeitem", { name: /main\.ts/u });
    await expect.element(file).toBeVisible();
    await file.click();
    expect(onOpenProjectFile).toHaveBeenCalledExactlyOnceWith(change.path, change);
    onOpenProjectFile.mockClear();
    await userEvent.keyboard("{Enter}");

    expect(onOpenProjectFile).toHaveBeenCalledExactlyOnceWith(change.path, change);
  });
  it("一万文件使用 End 跳转后聚焦挂载目标并保持虚拟行数量有界", async () => {
    const client = createClient();
    vi.mocked(client.listProjectFiles).mockResolvedValue({
      entries: Array.from({length:10_000}, (_,index) => ({path:`file-${String(index).padStart(5,"0")}.ts`,type:"file" as const})),
      path:null,
    });
    const screen = await renderTree(client, vi.fn());
    const root = screen.getByRole("treeitem", {name:"Project A",exact:true});
    await expect.element(screen.getByRole("treeitem", {name:"file-00000.ts",exact:true})).toBeVisible();
    root.element().focus();
    await userEvent.keyboard("{End}");
    const last = screen.getByRole("treeitem", { name: "file-09999.ts", exact: true });
    await expect.element(last).toHaveFocus();
    await expect.element(last).toBeInViewport();
    // 手动滚动暂时移出目标后，键盘应仍能从当前项继续导航。
    screen.getByRole("tree").element().scrollTop = 0;
    await expect.element(root).toBeInViewport();
    await expect.element(last).toHaveFocus();
    expect(screen.container.querySelectorAll('[role="treeitem"]').length).toBeLessThanOrEqual(40);
    await userEvent.keyboard("{Home}");
    await expect.element(root).toHaveFocus();
  });

});
