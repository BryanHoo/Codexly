import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { ProjectGitStatusCoordinator } from "@codexly/workbench/project-git-status-coordinator";

describe("ProjectGitStatusCoordinator focus", () => {
  it("refreshes only active Git status queries when the window regains focus", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const gitStatusQuery = vi.fn().mockResolvedValue({ branch: "main", repositoryMode: "root" });
    const unrelatedQuery = vi.fn().mockResolvedValue({ data: [] });
    const gitObserver = new QueryObserver(queryClient, {
      queryFn: gitStatusQuery,
      queryKey: ["projects", "project-1", "/repo", "git-status"],
    });
    const unrelatedObserver = new QueryObserver(queryClient, {
      queryFn: unrelatedQuery,
      queryKey: ["projects"],
    });
    const unsubscribeGit = gitObserver.subscribe(() => undefined);
    const unsubscribeUnrelated = unrelatedObserver.subscribe(() => undefined);
    await Promise.all([gitObserver.refetch(), unrelatedObserver.refetch()]);
    expect(gitObserver.getCurrentResult().data).toEqual({ branch: "main", repositoryMode: "root" });
    gitStatusQuery.mockResolvedValue({ branch: "feature/external-switch", repositoryMode: "root" });
    gitStatusQuery.mockClear();
    unrelatedQuery.mockClear();
    const target = new EventTarget();
    const coordinator = new ProjectGitStatusCoordinator(queryClient, {
      getProjectGitStatus: gitStatusQuery,
    });
    coordinator.observeProject("project-1", "/repo", false);
    const dispose = coordinator.subscribeWindowFocus(target);
    target.dispatchEvent(new Event("focus"));
    // 读取尚未完成时重复聚焦，不能取消手动刷新或重新发起同一查询。
    target.dispatchEvent(new Event("focus"));

    await vi.waitFor(() =>
      expect(gitObserver.getCurrentResult().data).toEqual({
        branch: "feature/external-switch",
        repositoryMode: "root",
      }),
    );
    expect(gitStatusQuery).toHaveBeenCalledOnce();
    expect(unrelatedQuery).not.toHaveBeenCalled();

    dispose();
    coordinator.dispose();
    gitStatusQuery.mockClear();
    target.dispatchEvent(new Event("focus"));
    await Promise.resolve();
    expect(gitStatusQuery).not.toHaveBeenCalled();

    unsubscribeGit();
    unsubscribeUnrelated();
    queryClient.clear();
  });
});

it.each(["none", "children"])(
  "does not refresh %s projects on window focus",
  async (repositoryMode) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const read = vi.fn().mockResolvedValue({ repositoryMode });
    const observer = new QueryObserver(queryClient, {
      queryKey: ["projects", "plain", "/plain", "git-status"],
      queryFn: read,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    read.mockClear();
    const target = new EventTarget();
    const coordinator = new ProjectGitStatusCoordinator(queryClient, { getProjectGitStatus: read });
    coordinator.observeProject("plain", "/plain", false);
    const dispose = coordinator.subscribeWindowFocus(target);
    target.dispatchEvent(new Event("focus"));
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
    dispose();
    coordinator.dispose();
    unsubscribe();
    queryClient.clear();
  },
);
