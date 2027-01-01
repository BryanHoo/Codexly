import {
  projectGitCommitFileDiffQueryOptions,
  projectGitCommitFilesInfiniteQueryOptions,
} from "@codexly/workbench/project-git-file-diff";
import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  type CodexlyGitHistoryClient,
  type CodexlyGitCommitReviewClient,
  type CodexlyGitStatusClient,
  type CodexlyFileTreeClient,
  projectGitHistoryInfiniteQueryOptions,
  projectGitStatusQueryOptions,
  projectGitDetailedStatusQueryOptions,
  projectGitRepositoryStatusQueryOptions,
  projectFileTreeQueryOptions,
  flattenProjectTaskPages,
  removeProjectTaskFromInfiniteData,
  reorderProjectPage,
  replaceProjectTaskInInfiniteData,
  upsertProjectTaskInInfiniteData,
  upsertProjectInPage,
} from "./project-queries.js";
import { project, rootPath, task } from "./project-queries.test-support.js";

describe("project Git queries", () => {
  it("inserts or replaces a worktree project without changing sibling order", () => {
    const worktreeProject = {
      ...project,
      id: "codexly-worktree",
      name: "Codexly-worktree",
      rootPath: "/workspace/Codexly-worktree",
    };
    const page = { data: [project], nextCursor: null };

    expect(upsertProjectInPage(undefined, worktreeProject)).toEqual({
      data: [worktreeProject],
      nextCursor: null,
    });
    expect(upsertProjectInPage(page, worktreeProject).data).toEqual([worktreeProject, project]);
    expect(
      upsertProjectInPage(
        { data: [project, worktreeProject], nextCursor: null },
        { ...worktreeProject, name: "Review worktree" },
      ).data,
    ).toEqual([project, { ...worktreeProject, name: "Review worktree" }]);
  });

  it("inserts a created task immediately and replaces it when fresh metadata arrives", () => {
    const initialData = {
      pageParams: [undefined, "next-page"],
      pages: [
        { data: [task], nextCursor: "next-page" },
        { data: [{ ...task, id: "task-older" }], nextCursor: null },
      ],
    };
    const createdTask = {
      ...task,
      id: "task-created",
      title: "新聊天",
      updatedAt: "2026-07-26T08:00:00.000Z",
    };
    const materializedTask = { ...createdTask, title: "发送你好" };

    const insertedData = upsertProjectTaskInInfiniteData(initialData, createdTask);
    const refreshedData = upsertProjectTaskInInfiniteData(insertedData, materializedTask);

    expect(flattenProjectTaskPages(insertedData)).toEqual([
      createdTask,
      task,
      { ...task, id: "task-older" },
    ]);
    expect(flattenProjectTaskPages(refreshedData)).toEqual([
      materializedTask,
      task,
      { ...task, id: "task-older" },
    ]);
    expect(refreshedData).toMatchObject({
      pageParams: [undefined, "next-page"],
      pages: [{ nextCursor: "next-page" }, { nextCursor: null }],
    });
  });

  it("replaces and removes task metadata without changing sibling order", () => {
    const sibling = { ...task, id: "task-2", title: "Sibling" };
    const infiniteData = {
      pageParams: [undefined, "next-page"],
      pages: [
        { data: [sibling], nextCursor: "next-page" },
        { data: [task], nextCursor: null },
      ],
    };

    const replacedData = replaceProjectTaskInInfiniteData(infiniteData, {
      ...task,
      pinned: true,
    });
    const removedData = removeProjectTaskFromInfiniteData(infiniteData, task.id);

    expect(flattenProjectTaskPages(replacedData)).toEqual([sibling, { ...task, pinned: true }]);
    expect(flattenProjectTaskPages(removedData)).toEqual([sibling]);
    expect(removedData).toMatchObject({
      pageParams: [undefined, "next-page"],
      pages: [{ nextCursor: "next-page" }, { nextCursor: null }],
    });
  });

  it("reorders a complete project page and rejects stale project sets", () => {
    const secondProject = { ...project, id: "superwork", name: "superwork" };
    const page = { data: [project, secondProject], nextCursor: null };

    expect(reorderProjectPage(page, [secondProject.id, project.id])).toEqual({
      data: [secondProject, project],
      nextCursor: null,
    });
    expect(reorderProjectPage(page, [project.id])).toBeUndefined();
    expect(reorderProjectPage(page, [project.id, "missing"])).toBeUndefined();
    expect(reorderProjectPage(page, [project.id, project.id])).toBeUndefined();
  });

  it("refreshes Project Git status whenever the workbench query mounts", async () => {
    const getProjectGitStatus = vi.fn<CodexlyGitStatusClient["getProjectGitStatus"]>(() =>
      Promise.resolve({
        baseBranches: ["origin/main"],
        branch: "main",
        branches: ["main"],
        repositoryMode: "root",
        snapshot: "a".repeat(64),
        staged: [],
        unstaged: [],
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const options = projectGitStatusQueryOptions("codexly", rootPath, {
      getProjectGitStatus,
    });

    await expect(queryClient.fetchQuery(options)).resolves.toEqual({
      baseBranches: ["origin/main"],
      branch: "main",
      branches: ["main"],
      repositoryMode: "root",
      snapshot: "a".repeat(64),
      staged: [],
      unstaged: [],
    });

    expect(options.queryKey).toEqual(["projects", "codexly", rootPath, "git-status"]);
    expect(options.refetchInterval).toBeUndefined();
    expect(options.refetchOnMount).toBeTypeOf("function");
    expect(getProjectGitStatus).toHaveBeenCalledOnce();
    expect(getProjectGitStatus.mock.calls[0]?.[0]).toBe("codexly");
    expect(getProjectGitStatus.mock.calls[0]?.[1]).toEqual({ rootPath });
    expect(getProjectGitStatus.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each(["none", "children"] as const)(
    "does not automatically refetch cached %s status on remount",
    async (repositoryMode) => {
      const status = {
        repositoryMode,
        baseBranches: [],
        branch: null,
        branches: [],
        snapshot: "plain",
        staged: [],
        unstaged: [],
      };
      const getProjectGitStatus = vi.fn().mockResolvedValue(status);
      const queryClient = new QueryClient();
      const options = projectGitStatusQueryOptions("plain", rootPath, { getProjectGitStatus });
      await queryClient.fetchQuery(options);
      getProjectGitStatus.mockClear();
      const observer = new QueryObserver(queryClient, options);
      const unsubscribe = observer.subscribe(() => undefined);
      await Promise.resolve();
      expect(getProjectGitStatus).not.toHaveBeenCalled();
      unsubscribe();
      queryClient.clear();
    },
  );

  it("isolates an on-demand detailed Git status by repository and snapshot", async () => {
    const getProjectGitStatus = vi.fn<CodexlyGitStatusClient["getProjectGitStatus"]>(() =>
      Promise.resolve({
        baseBranches: ["origin/main"],
        branch: "main",
        branches: ["main"],
        repositoryMode: "root",
        snapshot: "a".repeat(64),
        staged: [],
        unstaged: [],
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const options = projectGitDetailedStatusQueryOptions(
      "codexly",
      rootPath,
      null,
      "a".repeat(64),
      true,
      { getProjectGitStatus },
    );

    await queryClient.fetchQuery(options);

    expect(options.queryKey).toEqual([
      "projects",
      "codexly",
      rootPath,
      "git-status-detail",
      null,
      "a".repeat(64),
    ]);
    expect(getProjectGitStatus.mock.calls[0]?.[1]).toEqual({ paged: true, rootPath });
  });

  it("joins pages only within the requested Git snapshot", async () => {
    const snapshot = "a".repeat(64);
    const file = { kind: "update" as const, path: "one", diff: "" };
    const first = {
      baseBranches: [],
      branch: "main",
      branches: ["main"],
      repositoryMode: "root" as const,
      snapshot,
      totalChanges: 2,
      nextCursor: snapshot + ":1",
      staged: [file],
      unstaged: [],
    };
    const last = { ...first, staged: [], unstaged: [{ ...file, path: "two" }] };
    const getProjectGitStatus = vi
      .fn<CodexlyGitStatusClient["getProjectGitStatus"]>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...last, nextCursor: snapshot + ":2" })
      .mockResolvedValueOnce({ ...first, snapshot: "b".repeat(64) });
    const client = new QueryClient();
    const options = projectGitDetailedStatusQueryOptions(
      "codexly",
      rootPath,
      null,
      snapshot,
      true,
      { getProjectGitStatus },
    );
    await expect(client.fetchQuery({ ...options, retry: false })).rejects.toThrow(
      "Git status changed",
    );
    expect(getProjectGitStatus.mock.calls[1]?.[1]).toEqual({
      rootPath,
      paged: true,
      cursor: first.nextCursor,
    });
    const { nextCursor: _cursor, ...end } = last;
    getProjectGitStatus.mockResolvedValueOnce(first).mockResolvedValueOnce(end);
    const status = await client.fetchQuery(options);
    expect(status.staged).toEqual(first.staged);
    expect(status.unstaged).toEqual(end.unstaged);
    expect(status.nextCursor).toBeUndefined();
  });

  it("loads a selected child repository status into an isolated query", async () => {
    const getProjectGitStatus = vi.fn<CodexlyGitStatusClient["getProjectGitStatus"]>(() =>
      Promise.resolve({
        baseBranches: ["main"],
        branch: "feat/frontend",
        branches: ["feat/frontend", "main"],
        repositoryMode: "root",
        snapshot: "b".repeat(64),
        staged: [],
        unstaged: [],
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const options = projectGitRepositoryStatusQueryOptions("codexly", rootPath, "frontend", true, {
      getProjectGitStatus,
    });

    await queryClient.fetchQuery(options);

    expect(options.queryKey).toEqual(["projects", "codexly", rootPath, "git-status", "frontend"]);
    expect(getProjectGitStatus.mock.calls[0]?.[0]).toBe("codexly");
    expect(getProjectGitStatus.mock.calls[0]?.[1]).toEqual({
      includeDiff: true,
      repository: "frontend",
      rootPath,
    });
    expect(getProjectGitStatus.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("loads Git history twenty commits at a time for one repository tab", async () => {
    const commit = {
      authoredAt: "2026-08-06T08:30:00+08:00",
      authorEmail: "developer@example.com",
      authorName: "Developer",
      sha: "a".repeat(40),
      title: "feat(git): 添加历史记录",
    };
    const getProjectGitHistory = vi
      .fn<CodexlyGitHistoryClient["getProjectGitHistory"]>()
      .mockResolvedValueOnce({
        branch: "release/server",
        commits: [commit],
        nextCursor: "20",
        repositories: ["apps/web", "packages/server"],
        repository: "packages/server",
        repositoryMode: "children",
      })
      .mockResolvedValueOnce({
        branch: "release/server",
        commits: [{ ...commit, sha: "b".repeat(40) }],
        nextCursor: null,
        repositories: ["apps/web", "packages/server"],
        repository: "packages/server",
        repositoryMode: "children",
      });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const options = projectGitHistoryInfiniteQueryOptions(
      "codexly",
      rootPath,
      "packages/server",
      true,
      { getProjectGitHistory },
    );
    const observer = new InfiniteQueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => undefined);

    await observer.refetch();
    await observer.fetchNextPage();

    expect(options.queryKey).toEqual([
      "projects",
      "codexly",
      rootPath,
      "git-history",
      "packages/server",
    ]);
    expect(getProjectGitHistory.mock.calls[0]?.slice(0, 2)).toEqual([
      "codexly",
      { repository: "packages/server", rootPath },
    ]);
    expect(getProjectGitHistory.mock.calls[1]?.slice(0, 2)).toEqual([
      "codexly",
      { cursor: "20", repository: "packages/server", rootPath },
    ]);
    expect(getProjectGitHistory.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
    expect(
      projectGitHistoryInfiniteQueryOptions("codexly", rootPath, undefined, false, {
        getProjectGitHistory,
      }).enabled,
    ).toBe(false);
    unsubscribe();
  });

  it("isolates paginated commit files and selected file Diff queries", async () => {
    const sha = "a".repeat(40);
    const getProjectGitCommitFiles = vi
      .fn<CodexlyGitCommitReviewClient["getProjectGitCommitFiles"]>()
      .mockResolvedValueOnce({
        files: [{ kind: "update", path: "src/index.ts" }],
        nextCursor: "100",
      })
      .mockResolvedValueOnce({
        files: [{ kind: "create", path: "src/new.ts" }],
        nextCursor: null,
      });
    const getProjectGitCommitFileDiff = vi
      .fn<CodexlyGitCommitReviewClient["getProjectGitCommitFileDiff"]>()
      .mockResolvedValue({ diff: "@@ -1 +1 @@", truncated: false });
    const client = { getProjectGitCommitFileDiff, getProjectGitCommitFiles };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const filesOptions = projectGitCommitFilesInfiniteQueryOptions(
      "codexly",
      rootPath,
      "packages/server",
      sha,
      true,
      client,
    );
    const observer = new InfiniteQueryObserver(queryClient, filesOptions);
    const unsubscribe = observer.subscribe(() => undefined);

    await observer.refetch();
    await observer.fetchNextPage();
    const diffOptions = projectGitCommitFileDiffQueryOptions(
      "codexly",
      rootPath,
      "packages/server",
      sha,
      "index.ts",
      true,
      client,
    );
    await queryClient.fetchQuery(diffOptions);

    expect(filesOptions.queryKey).toEqual([
      "projects",
      "codexly",
      rootPath,
      "git-commit-files",
      "packages/server",
      sha,
    ]);
    expect(getProjectGitCommitFiles.mock.calls[1]?.[1]).toEqual({
      cursor: "100",
      repository: "packages/server",
      rootPath,
      sha,
    });
    expect(diffOptions.queryKey).toEqual([
      "projects",
      "codexly",
      rootPath,
      "git-commit-diff",
      "packages/server",
      sha,
      "index.ts",
    ]);
    expect(getProjectGitCommitFileDiff.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
    unsubscribe();
  });

  it("loads a project-scoped file tree directory with query cancellation", async () => {
    const listProjectFiles = vi.fn<CodexlyFileTreeClient["listProjectFiles"]>(() =>
      Promise.resolve({
        entries: [{ path: "src/components", type: "directory" }],
        path: "src",
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const options = projectFileTreeQueryOptions("codexly", rootPath, "src", {
      listProjectFiles,
    });

    await expect(queryClient.fetchQuery(options)).resolves.toEqual({
      entries: [{ path: "src/components", type: "directory" }],
      path: "src",
    });
    expect(options.queryKey).toEqual(["projects", "codexly", rootPath, "file-tree", "src"]);
    expect(listProjectFiles.mock.calls[0]?.[0]).toBe("codexly");
    expect(listProjectFiles.mock.calls[0]?.[1]).toBe(rootPath);
    expect(listProjectFiles.mock.calls[0]?.[2]).toBe("src");
    expect(listProjectFiles.mock.calls[0]?.[3]?.signal).toBeInstanceOf(AbortSignal);
  });
});
