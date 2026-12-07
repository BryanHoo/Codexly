import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { CommitChangesController } from "../../src/features/workbench/components/commit-changes-controller.js";
import {
  nativeClient,
  projectGitStatusQueryOptions,
} from "../../src/features/projects/project-queries.js";
import { i18n } from "../../src/i18n/i18n.js";
import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

it("从空变更列表刷新本地文件，并显示刷新进度", async () => {
  await i18n.changeLanguage("zh-CN");
  const projectId = "commit-manual-refresh";
  const rootPath = "/commit-manual-refresh";
  const before = {
    baseBranches: [],
    branch: "main",
    branches: ["main"],
    repositoryMode: "root" as const,
    snapshot: "a".repeat(64),
    staged: [],
    unstaged: [],
  };
  const after = {
    ...before,
    snapshot: "b".repeat(64),
    unstaged: [{ path: "app.ts", kind: "update" as const, diff: "+new" }],
  };
  const response = Promise.withResolvers<typeof after>();
  const statusRead = vi.fn().mockImplementation(() => response.promise);
  const client = Object.assign(Object.create(nativeClient) as typeof nativeClient, {
    getProjectGitStatus: statusRead,
    pushProjectCommits: vi.fn().mockResolvedValue({
      branch: "main",
      pushStatus: "checked",
      pushError: null,
    }),
  });
  const queryClient = new QueryClient();
  function Harness() {
    const status = useQuery({
      ...projectGitStatusQueryOptions(projectId, rootPath, client),
      initialData: before,
      refetchOnMount: false,
      staleTime: Infinity,
    });
    return (
      <CommitChangesController
        client={client}
        projectId={projectId}
        rootPath={rootPath}
        gitStatus={status.data}
        onOpenFileDiff={() => undefined}
      />
    );
  }
  try {
    // oxlint-disable-next-line typescript/await-thenable -- 渲染器在运行时提供异步释放。
    await using screen = await render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <div style={{ width: 320, height: 600 }}>
            <Harness />
          </div>
        </TooltipProvider>
      </QueryClientProvider>,
    );
    const refresh = screen.getByRole("button", { name: "刷新变更", exact: true });
    await refresh.click();
    await expect.element(screen.getByRole("button", { name: "正在刷新变更" })).toBeDisabled();
    expect(statusRead).toHaveBeenCalledOnce();
    response.resolve(after);
    await expect
      .element(screen.getByRole("treeitem", { name: "app.ts", exact: true }))
      .toBeVisible();
    await expect.element(refresh).toBeEnabled();
  } finally {
    queryClient.clear();
  }
});
