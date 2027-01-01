import { StrictMode, useState } from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { render } from "../../../tests/browser/render-component.js";
import { ProjectProvider } from "@codexly/workbench/views/project-provider";
import { useProjectActions } from "@codexly/workbench/views/project-context-state";
import type { CodexlyClient } from "./project-queries.js";
import type { ProjectGitStatus } from "@codexly/protocol";

function Refresh() {
  const cache = useQueryClient();
  const { gitStatusCoordinator } = useProjectActions();
  const [snapshot, setSnapshot] = useState<string>();
  return (
    <button
      type="button"
      onClick={async () => {
        await gitStatusCoordinator.refreshProject("p", "/repo");
        setSnapshot(
          cache.getQueryData<ProjectGitStatus>(["projects", "p", "/repo", "git-status"])
            ?.snapshot ?? "未刷新",
        );
      }}
    >
      {snapshot ?? "刷新"}
    </button>
  );
}

it("StrictMode 重放挂载后仍能刷新工作树，关闭窗口释放实时连接", async () => {
  let subscriptions = 0;
  const client = {
    listProjects: async () => ({ data: [] }),
    listTasks: async () => ({ data: [] }),
    getCapabilities: async () => ({}),
    getTaskActivities: async () => ({ data: [] }),
    subscribeWorkbenchChanges: () => {
      subscriptions += 1;
      return () => {
        subscriptions -= 1;
      };
    },
    getProjectGitStatus: async () => ({
      repositoryMode: "none",
      baseBranches: [],
      branch: null,
      branches: [],
      snapshot: "已刷新",
      staged: [],
      unstaged: [],
    }),
  } as unknown as CodexlyClient;
  const cache = new QueryClient();
  await using screen = await render(
    <StrictMode>
      <QueryClientProvider client={cache}>
        <ProjectProvider client={client}>
          <Refresh />
        </ProjectProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
  expect(subscriptions).toBeGreaterThan(0);
  const button = screen.getByRole("button");
  await button.click();
  await expect.element(button).toHaveTextContent("已刷新");
  await screen.unmount();
  expect(subscriptions).toBe(0);
  cache.clear();
});
