import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { useQuery } from "@tanstack/react-query";
import { projectGitDetailedStatusQueryOptions } from "@codexly/workbench/project-git-queries";
import type { ProjectGitStatus } from "@codexly/protocol";

it("隐藏时不读取统计，工作树刷新后只合并新快照的续页", async () => {
  const file = (path: string) => ({
    path,
    kind: "update" as const,
    diff: "",
    stats: { additions: 0, removals: 0 },
  });
  const initial: ProjectGitStatus = {
    branch: "main",
    baseBranches: [],
    branches: [],
    repositoryMode: "root",
    snapshot: "old",
    staged: [file("first")],
    unstaged: [],
    nextCursor: "old:1",
    totalChanges: 2,
  };
  const getProjectGitStatus = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce({ ...initial, staged: [file("second")], nextCursor: null })
    .mockResolvedValueOnce({
      ...initial,
      snapshot: "new",
      staged: [file("replacement")],
      totalChanges: 1,
      nextCursor: null,
    });
  const cache = new QueryClient();
  function Harness({ snapshot, visible }: { snapshot: string; visible: boolean }) {
    const { data } = useQuery(
      projectGitDetailedStatusQueryOptions("p", "/repo", null, snapshot, visible, {
        getProjectGitStatus,
      }),
    );
    return <output>{data?.staged.map((change) => change.path).join(",")}</output>;
  }
  const view = (snapshot: string, visible = true) => (
    <QueryClientProvider client={cache}>
      <Harness snapshot={snapshot} visible={visible} />
    </QueryClientProvider>
  );
  await using screen = await render(view("old", false));
  expect(getProjectGitStatus).not.toHaveBeenCalled();
  await screen.rerender(view("old"));
  await expect.element(screen.getByText("first,second", { exact: true })).toBeVisible();
  expect(getProjectGitStatus.mock.calls[1]?.[1]).toEqual({
    rootPath: "/repo",
    paged: true,
    cursor: "old:1",
  });
  await screen.rerender(view("new"));
  await expect.element(screen.getByText("replacement", { exact: true })).toBeVisible();
  cache.clear();
});
