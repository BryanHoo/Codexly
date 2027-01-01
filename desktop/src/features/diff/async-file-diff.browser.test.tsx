import { expect, it, vi } from "vitest";
import { render } from "../../../tests/browser/render-component.js";
import { TooltipProvider } from "../../shared/components/core/tooltip.js";
import { ProjectGitDiff } from "@codexly/workbench/views/git-commit-review";
import type { CodexlyClient } from "@codexly/client";
import type { ProjectGitStatus } from "@codexly/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { i18n } from "@codexly/workbench/i18n";
import type { AgentFileChange } from "@codexly/ui/core/file-change";
import "../../shared/styles/globals.css";

const first: AgentFileChange = { path: "first.txt", kind: "update", diff: "" };
const second = { ...first, path: "second.txt" };
const status: ProjectGitStatus = {
  branch: "main",
  baseBranches: [],
  branches: [],
  repositoryMode: "root",
  snapshot: "file-version",
  staged: [],
  unstaged: [{ ...second, diff: "@@ -1 +1 @@\n-old\n+new\n" }],
};

function setup() {
  const getProjectGitStatus = vi.fn<CodexlyClient["getProjectGitStatus"]>();
  const cache = new QueryClient();
  const view = (change: AgentFileChange) => (
    <QueryClientProvider client={cache}>
      <TooltipProvider>
        <ProjectGitDiff
          panel
          change={change}
          git={{ snapshot: "summary", side: "unstaged" }}
          client={{ getProjectGitStatus }}
          projectId="project"
          rootPath="/repo"
        />
      </TooltipProvider>
    </QueryClientProvider>
  );
  return { getProjectGitStatus, view };
}

it("审核切换时取消旧请求，只显示当前文件并忽略迟到的补丁", async () => {
  const { view, getProjectGitStatus } = setup();
  let resolveFirst!: (value: ProjectGitStatus) => void;
  const pending = new Promise<ProjectGitStatus>((resolve) => {
    resolveFirst = resolve;
  });
  getProjectGitStatus.mockReturnValueOnce(pending).mockResolvedValueOnce(status);
  await using screen = await render(view(first));
  await expect
    .poll(() => getProjectGitStatus.mock.calls.map(([, request]) => request.diffPath))
    .toEqual(["first.txt"]);
  await screen.rerender(view(second));
  await expect
    .element(screen.getByRole("region", { name: "second.txt", exact: true }))
    .toBeVisible();
  expect(getProjectGitStatus.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  resolveFirst({ ...status, unstaged: [{ ...first, diff: "+old" }] });
  await expect
    .element(screen.getByRole("region", { name: "first.txt", exact: true }))
    .not.toBeInTheDocument();
  expect(getProjectGitStatus.mock.calls.map(([, request]) => request.diffPath)).toEqual([
    "first.txt",
    "second.txt",
  ]);
});

it("补丁读取失败后可重试原文件", async () => {
  await i18n.changeLanguage("zh-CN");
  const { view, getProjectGitStatus } = setup();
  getProjectGitStatus.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(status);
  await using screen = await render(view(second));
  await screen
    .getByRole("button", { name: i18n.t("gitHistory.retry", { ns: "conversation" }) })
    .click();
  await expect.element(screen.getByRole("region", { name: "second.txt" })).toBeVisible();
});
