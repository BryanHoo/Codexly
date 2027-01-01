import type { CodexlyClient } from "@codexly/client";
import type {
  CommitProjectChangesRequest,
  GenerateCommitMessageRequest,
  ProjectGitHistoryPage,
} from "@codexly/protocol";
import { isRootGitProject } from "@codexly/frontend-core/project-git-availability";
import { infiniteQueryOptions, mutationOptions, queryOptions } from "@tanstack/react-query";

export function isGitUnavailableError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "GIT_NOT_FOUND";
}

export function shouldRetryGitQuery(failureCount: number, error: Error): boolean {
  return !isGitUnavailableError(error) && failureCount < 1;
}

export function projectGitStatusQueryOptions(
  projectId: string,
  rootPath: string,
  client: Pick<CodexlyClient, "getProjectGitStatus">,
  enabled = true,
) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) => client.getProjectGitStatus(projectId, { rootPath }, { signal }),
    queryKey: ["projects", projectId, rootPath, "git-status"] as const,
    // 初次允许探测；确认非 Git 后仅显式刷新，避免挂载和窗口聚焦重复读取。
    refetchOnMount: (query) =>
      query.state.data === undefined || isRootGitProject(query.state.data) ? "always" : false,
    refetchOnWindowFocus: (query) => isRootGitProject(query.state.data),
    retry: shouldRetryGitQuery,
  });
}

export function projectGitDetailedStatusQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | null,
  snapshot: string,
  enabled: boolean,
  client: Pick<CodexlyClient, "getProjectGitStatus">,
) {
  return queryOptions({
    enabled,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      // 面板只拉取路径和行数，补丁由当前预览单独加载。切换工作树或关闭面板时取消续页。
      const query = { paged: true, rootPath, ...(repository === null ? {} : { repository }) };
      const first = await client.getProjectGitStatus(projectId, query, { signal });
      if (first.snapshot !== snapshot) throw new Error("Git status changed during pagination");
      if (!first.nextCursor) return first;
      const { nextCursor, ...status } = first;
      const staged = [...first.staged];
      const unstaged = [...first.unstaged];
      let cursor: string | null | undefined = nextCursor;
      while (cursor) {
        // 快照失效后服务端会返回新首页，不能把它追加到旧清单，或反复读取同一页。
        if (cursor !== snapshot + ":" + String(staged.length + unstaged.length)) {
          throw new Error("Invalid Git status cursor");
        }
        const page = await client.getProjectGitStatus(projectId, { ...query, cursor }, { signal });
        if (page.snapshot !== snapshot || page.staged.length + page.unstaged.length === 0) {
          throw new Error("Git status changed during pagination");
        }
        staged.push(...page.staged);
        unstaged.push(...page.unstaged);
        cursor = page.nextCursor;
      }
      if (status.totalChanges !== staged.length + unstaged.length) {
        throw new Error("Incomplete Git status");
      }
      return { ...status, staged, unstaged };
    },
    queryKey: ["projects", projectId, rootPath, "git-status-detail", repository, snapshot] as const,
    retry: shouldRetryGitQuery,
  });
}

export function projectGitRepositoryStatusQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | null,
  enabled: boolean,
  client: Pick<CodexlyClient, "getProjectGitStatus">,
) {
  return queryOptions({
    enabled: enabled && repository !== null,
    queryFn: ({ signal }) =>
      repository === null
        ? Promise.reject(new Error("Git repository is not selected"))
        : client.getProjectGitStatus(
            projectId,
            { includeDiff: true, repository, rootPath },
            { signal },
          ),
    queryKey: ["projects", projectId, rootPath, "git-status", repository] as const,
    retry: shouldRetryGitQuery,
  });
}

export function projectGitHistoryInfiniteQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | undefined,
  enabled: boolean,
  client: Pick<CodexlyClient, "getProjectGitHistory">,
) {
  return infiniteQueryOptions<
    ProjectGitHistoryPage,
    Error,
    { pageParams: (string | undefined)[]; pages: ProjectGitHistoryPage[] },
    readonly ["projects", string, string, "git-history", string | null],
    string | undefined
  >({
    enabled,
    getNextPageParam: (lastPage, _pages, lastPageParam) =>
      lastPage.nextCursor === null || lastPage.nextCursor === lastPageParam
        ? undefined
        : lastPage.nextCursor,
    initialPageParam: undefined,
    queryFn: ({ pageParam, signal }) =>
      client.getProjectGitHistory(
        projectId,
        {
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
          ...(repository === undefined ? {} : { repository }),
          rootPath,
        },
        { signal },
      ),
    queryKey: ["projects", projectId, rootPath, "git-history", repository ?? null] as const,
  });
}

export function projectCommitMessageMutationOptions(
  projectId: string,
  rootPath: string,
  client: Pick<CodexlyClient, "generateCommitMessage">,
) {
  return mutationOptions({
    // 生成结果会直接回填提交信息，仅失败时需要额外通知。
    meta: { actionNotification: { successMessage: false } },
    mutationFn: ({
      signal,
      ...request
    }: GenerateCommitMessageRequest & { signal?: AbortSignal }) => {
      return signal
        ? client.generateCommitMessage(projectId, rootPath, request, { signal })
        : client.generateCommitMessage(projectId, rootPath, request);
    },
    mutationKey: ["projects", projectId, rootPath, "git", "commit-message"] as const,
    scope: { id: `project-git-message:${projectId}:${rootPath}` },
  });
}

export function projectCommitChangesMutationOptions(
  projectId: string,
  rootPath: string,
  client: Pick<CodexlyClient, "commitProjectChanges">,
) {
  return mutationOptions({
    // 点击后可能等待同仓库前一笔写入。不可用刷新后的快照替换用户确认的版本，
    // 否则另一端在排队期间写入的同名文件也会被提交。由后台原子校验原版本。
    mutationFn: (request: CommitProjectChangesRequest) =>
      client.commitProjectChanges(projectId, rootPath, request),
    mutationKey: ["projects", projectId, rootPath, "git", "commit"] as const,
    scope: { id: `project-git-mutation:${projectId}:${rootPath}` },
  });
}
