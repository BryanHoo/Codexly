import { savedPromptsStore } from "@codexly/ui/core/saved-prompts-store";
import {
  engineModelsQuery,
  engineSettingsQuery,
  engineSettingsMutation,
} from "@codexly/frontend-core/engine-settings-query";
import { isRootGitProject } from "@codexly/frontend-core/project-git-availability";
import type { CodexlyClient } from "@codexly/client";
import type {
  AgentModelPage,
  AgentProjectDefaults,
  AgentTaskSettings,
  CommitProjectChangesRequest,
  GenerateCommitMessageRequest,
  ProjectGitHistoryPage,
  ProjectGitCommitFilesPage,
} from "@codexly/protocol";
import { infiniteQueryOptions, mutationOptions, queryOptions } from "@tanstack/react-query";

import {
  codexlyClient,
  type CodexlyCapabilitiesClient,
  type CodexlyModelsClient,
  type CodexlySettingsClient,
  type CodexlySkillsClient,
  type CodexlyGitStatusClient,
  type CodexlyGitHistoryClient,
  type CodexlyGitCommitReviewClient,
  type CodexlyFileTreeReadClient,
  type CodexlyProjectOpenClient,
  type CodexlyReadClient,
} from "./project-query-contracts.js";

type TaskPinMutationInput = Readonly<{
  pinned: boolean;
  projectId: string;
  taskId: string;
}>;

type TaskRenameMutationInput = Readonly<{
  projectId: string;
  taskId: string;
  title: string;
}>;

type TaskArchiveMutationInput = Readonly<{ projectId: string; taskId: string }>;
type ProjectRenameMutationInput = Readonly<{ name: string; projectId: string }>;

export function taskPinMutationOptions(client: Pick<CodexlyClient, "pinTask"> = codexlyClient) {
  return mutationOptions({
    mutationFn: ({ pinned, projectId, taskId }: TaskPinMutationInput) =>
      client.pinTask(projectId, taskId, pinned),
    mutationKey: ["tasks", "pin"] as const,
  });
}

export function taskRenameMutationOptions(
  client: Pick<CodexlyClient, "renameTask"> = codexlyClient,
) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId, title }: TaskRenameMutationInput) =>
      client.renameTask(projectId, taskId, title),
    mutationKey: ["tasks", "rename"] as const,
  });
}

export function taskArchiveMutationOptions(
  client: Pick<CodexlyClient, "archiveTask"> = codexlyClient,
) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.archiveTask(projectId, taskId),
    mutationKey: ["tasks", "archive"] as const,
  });
}

export function taskUnarchiveMutationOptions(
  client: Pick<CodexlyClient, "unarchiveTask"> = codexlyClient,
) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.unarchiveTask(projectId, taskId),
    mutationKey: ["tasks", "unarchive"] as const,
  });
}

export function taskDeleteMutationOptions(
  client: Pick<CodexlyClient, "deleteTask"> = codexlyClient,
) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.deleteTask(projectId, taskId),
    mutationKey: ["tasks", "delete"] as const,
  });
}

export function projectRenameMutationOptions(
  client: Pick<CodexlyClient, "renameProject"> = codexlyClient,
) {
  return mutationOptions({
    mutationFn: ({ name, projectId }: ProjectRenameMutationInput) =>
      client.renameProject(projectId, name),
    mutationKey: ["projects", "rename"] as const,
    scope: { id: "projects:actions" },
  });
}

export function projectRemoveMutationOptions(
  client: Pick<CodexlyClient, "removeProject"> = codexlyClient,
) {
  return mutationOptions({
    mutationFn: async ({ projectId, permanent }: { projectId: string; permanent: boolean }) => {
      if (permanent) savedPromptsStore.assertProjectRemovalWritable(projectId);
      const response = await client.removeProject(projectId, { permanent });
      // 远端确认删除成功后清理本机数据；请求失败时保留原提示词。
      if (permanent) savedPromptsStore.removeProject(projectId);
      return response;
    },
    mutationKey: ["projects", "remove"] as const,
    scope: { id: "projects:actions" },
  });
}

export function capabilitiesQueryOptions(client: CodexlyCapabilitiesClient = codexlyClient) {
  return queryOptions({
    queryFn: ({ signal }) => client.getCapabilities({ signal }),
    queryKey: ["capabilities"] as const,
  });
}

export function modelsQueryOptions(
  client: CodexlyModelsClient & {
    getEngineProfile?: (engine: "claude") => Promise<{ models: AgentModelPage }>;
  } = codexlyClient,
  engine: "codex" | "claude" = "codex",
) {
  return queryOptions(engineModelsQuery(client, engine));
}

export function globalSettingsQueryOptions(
  client: CodexlySettingsClient = codexlyClient,
  engine: "codex" | "claude" = "codex",
) {
  return queryOptions(engineSettingsQuery(client, engine));
}

export function globalSettingsMutationOptions(
  client: CodexlySettingsClient = codexlyClient,
  engine: "codex" | "claude" = "codex",
) {
  return mutationOptions(engineSettingsMutation(client, engine));
}

export function projectOpenCapabilitiesQueryOptions(
  projectId: string,
  client: CodexlyProjectOpenClient = codexlyClient,
  enabled = true,
) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) => client.getProjectOpenCapabilities(projectId, { signal }),
    queryKey: ["projects", projectId, "open-capabilities"] as const,
    staleTime: 60_000,
  });
}

export function skillsQueryOptions(
  projectId: string,
  client: CodexlySkillsClient = codexlyClient,
  enabled = true,
) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) => client.listSkills(projectId, { signal }),
    queryKey: ["projects", projectId, "skills"] as const,
  });
}

export function projectDefaultsQueryOptions(
  projectId: string,
  client: Pick<CodexlyClient, "getProjectDefaults"> = codexlyClient,
  enabled = true,
) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) => client.getProjectDefaults(projectId, { signal }),
    queryKey: ["projects", projectId, "defaults"] as const,
  });
}

export function projectDefaultsMutationOptions(
  projectId: string,
  client: Pick<CodexlyClient, "updateProjectDefaults"> = codexlyClient,
) {
  return mutationOptions({
    meta: { actionNotification: { successMessage: false } },
    mutationFn: (settings: AgentProjectDefaults) =>
      client.updateProjectDefaults(projectId, settings),
    mutationKey: ["projects", projectId, "defaults", "update"] as const,
    scope: { id: `project-defaults:${projectId}` },
  });
}

export function taskSettingsMutationOptions(
  projectId: string,
  taskId: string,
  client: Pick<CodexlyClient, "updateTaskSettings"> = codexlyClient,
) {
  return mutationOptions({
    meta: { actionNotification: { successMessage: false } },
    mutationFn: (settings: AgentTaskSettings) =>
      client.updateTaskSettings(projectId, taskId, settings),
    mutationKey: ["projects", projectId, "tasks", taskId, "settings", "update"] as const,
    scope: { id: `task-settings:${projectId}:${taskId}` },
  });
}

export function projectsQueryOptions(client: CodexlyReadClient = codexlyClient) {
  return queryOptions({
    queryFn: ({ signal }) => client.listProjects({ signal }),
    queryKey: ["projects"] as const,
  });
}

export function projectReorderMutationOptions(
  client: Pick<CodexlyClient, "reorderProjects"> = codexlyClient,
) {
  return mutationOptions({
    mutationFn: (projectIds: readonly string[]) => client.reorderProjects(projectIds),
    mutationKey: ["projects", "reorder"] as const,
    scope: { id: "projects:reorder" },
  });
}

export function projectGitStatusQueryOptions(
  projectId: string,
  rootPath: string,
  client: CodexlyGitStatusClient = codexlyClient,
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
    retry: 1,
  });
}

export function projectGitDetailedStatusQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | null,
  snapshot: string,
  enabled: boolean,
  client: CodexlyGitStatusClient = codexlyClient,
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
    retry: 1,
  });
}

export function projectGitRepositoryStatusQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | null,
  enabled: boolean,
  client: CodexlyGitStatusClient = codexlyClient,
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
    retry: 1,
  });
}

export function projectGitHistoryInfiniteQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | undefined,
  enabled: boolean,
  client: CodexlyGitHistoryClient = codexlyClient,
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

export function projectGitCommitFilesInfiniteQueryOptions(
  projectId: string,
  rootPath: string,
  repository: string | undefined,
  sha: string,
  enabled: boolean,
  client: CodexlyGitCommitReviewClient = codexlyClient,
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
  client: CodexlyGitCommitReviewClient = codexlyClient,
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

export function projectCommitMessageMutationOptions(
  projectId: string,
  rootPath: string,
  client: Pick<CodexlyClient, "generateCommitMessage"> = codexlyClient,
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
  refreshSnapshot: () => Promise<string>,
) {
  return mutationOptions({
    mutationFn: async (request: CommitProjectChangesRequest) =>
      client.commitProjectChanges(
        projectId,
        rootPath,
        request.repository === undefined
          ? { ...request, expectedSnapshot: await refreshSnapshot() }
          : request,
      ),
    mutationKey: ["projects", projectId, rootPath, "git", "commit"] as const,
    scope: { id: `project-git-mutation:${projectId}:${rootPath}` },
  });
}

export function projectFileTreeQueryOptions(
  projectId: string,
  rootPath: string,
  directoryPath: string | null,
  client: CodexlyFileTreeReadClient = codexlyClient,
  enabled = true,
) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) =>
      client.listProjectFiles(projectId, rootPath, directoryPath, { signal }),
    queryKey: ["projects", projectId, rootPath, "file-tree", directoryPath] as const,
    staleTime: 30_000,
  });
}
