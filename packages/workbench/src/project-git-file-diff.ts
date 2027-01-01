import type { CodexlyClient } from "@codexly/client";
import { readGitFileDiff, readGitFilePage } from "@codexly/frontend-core/project-git-file-diff";
import type { ProjectGitStatus, ProjectGitCommitFilesPage } from "@codexly/protocol";
import type { AgentFileChange } from "@codexly/ui/core/file-change";
import { queryOptions, infiniteQueryOptions } from "@tanstack/react-query";

export type GitCommitReviewClient = Pick<
  CodexlyClient,
  "getProjectGitCommitFiles" | "getProjectGitCommitFileDiff"
>;

// 提交只包含所选路径的一个版本。审阅可同时查看两侧，提交预览须与 Rust 实际暂存优先规则一致。
export function commitFilePreview(
  change: AgentFileChange,
  status: ProjectGitStatus,
): AgentFileChange {
  if (change.diff && !change.truncated) return change;
  const staged = status.staged.some((entry) => entry.path === change.path);
  return { ...change, git: { snapshot: status.snapshot, side: staged ? "staged" : "unstaged" } };
}

export function projectGitFileDiffQueryOptions(
  client: Pick<CodexlyClient, "getProjectGitStatus">,
  projectId: string,
  rootPath: string,
  path: string,
  { side, snapshot }: NonNullable<AgentFileChange["git"]>,
) {
  const read = (diffStaged: boolean, signal: AbortSignal, cursor?: string) =>
    client.getProjectGitStatus(
      projectId,
      {
        rootPath,
        diffPath: path,
        diffStaged,
        ...(cursor === undefined ? {} : { cursor }),
      },
      { signal },
    );
  return queryOptions({
    queryKey: ["projects", projectId, rootPath, "git-file-diff", snapshot, side, path] as const,
    // 同一快照的并发视图合并读取。大补丁只保留至最后一个视图关闭，取消尚未完成的读取。
    gcTime: 0,
    staleTime: 30_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const loaded = await readGitFileDiff(path, side, (staged) => read(staged, signal));
      if (!loaded.truncated) return loaded;
      return {
        ...loaded,
        readPage: (cursor: string, pageSignal: AbortSignal) =>
          readGitFilePage(path, side, cursor, (staged, offset) => read(staged, pageSignal, offset)),
      };
    },
  });
}

export function projectGitCommitFilesInfiniteQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | undefined,
  sha: string,
  enabled: boolean,
  client: GitCommitReviewClient,
) {
  return infiniteQueryOptions<
    ProjectGitCommitFilesPage,
    Error,
    { pageParams: (string | undefined)[]; pages: ProjectGitCommitFilesPage[] },
    readonly ["projects", string, string, "git-commit-files", string | null, string],
    string | undefined
  >({
    enabled,
    getNextPageParam: (lastPage, _pages, lastPageParam) =>
      lastPage.nextCursor === null || lastPage.nextCursor === lastPageParam
        ? undefined
        : lastPage.nextCursor,
    initialPageParam: undefined,
    queryFn: ({ pageParam, signal }) =>
      client.getProjectGitCommitFiles(
        projectId,
        {
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
          ...(repository === undefined ? {} : { repository }),
          rootPath,
          sha,
        },
        { signal },
      ),
    queryKey: [
      "projects",
      projectId,
      rootPath,
      "git-commit-files",
      repository ?? null,
      sha,
    ] as const,
  });
}

export function projectGitCommitFileDiffQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | undefined,
  sha: string,
  path: string,
  enabled: boolean,
  client: GitCommitReviewClient,
) {
  return queryOptions({
    enabled,
    gcTime: 30_000,
    queryFn: ({ signal }) =>
      client.getProjectGitCommitFileDiff(
        projectId,
        {
          path,
          ...(repository === undefined ? {} : { repository }),
          rootPath,
          sha,
        },
        { signal },
      ),
    queryKey: [
      "projects",
      projectId,
      rootPath,
      "git-commit-diff",
      repository ?? null,
      sha,
      path,
    ] as const,
    staleTime: Number.POSITIVE_INFINITY,
  });
}
