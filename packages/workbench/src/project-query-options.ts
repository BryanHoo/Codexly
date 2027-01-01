import {
  cacheRemovedProjectTask,
  cacheUnarchivedProjectTask,
  replaceProjectTaskInQueryCaches,
} from "@codexly/ui/core/project-task-cache";
import { savedPromptsStore } from "@codexly/ui/core/saved-prompts-store";
import {
  engineModelsQuery,
  engineSettingsQuery,
  engineSettingsMutation,
} from "@codexly/frontend-core/engine-settings-query";
import type { CodexlyClient } from "@codexly/client";
import type { AgentProjectDefaults, AgentTaskSettings, Project } from "@codexly/protocol";
import { mutationOptions, queryOptions } from "@tanstack/react-query";

type TaskPinMutationInput = Readonly<{
  pinned: boolean;
  projectId: string;
  taskId: string;
}>;

type TaskRenameMutationInput = Readonly<{
  expectedTitle: string;
  projectId: string;
  taskId: string;
  title: string;
}>;

type TaskArchiveMutationInput = Readonly<{ projectId: string; taskId: string }>;
type ProjectRenameMutationInput = Readonly<{ name: string; project: Project }>;

// 写回执和缓存更新绑定到同一个 mutation，侧栏、标题栏和归档弹窗即使卸载也能同步结果。
export function taskPinMutationOptions(client: Pick<CodexlyClient, "pinTask">) {
  return mutationOptions({
    mutationFn: ({ pinned, projectId, taskId }: TaskPinMutationInput) =>
      client.pinTask(projectId, taskId, pinned),
    mutationKey: ["tasks", "pin"] as const,
    onSuccess: (response, _input, _result, context) => {
      replaceProjectTaskInQueryCaches(context.client, response.task, {
        pinned: response.pinnedTasks.data,
      });
    },
  });
}

export function taskRenameMutationOptions(client: Pick<CodexlyClient, "renameTask">) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId, title, expectedTitle }: TaskRenameMutationInput) =>
      client.renameTask(projectId, taskId, title, { expectedTitle }),
    onError: (error, { projectId }, _result, context) => {
      if ("code" in error && error.code === "TASK_TITLE_CHANGED") {
        void context.client.invalidateQueries({ queryKey: ["projects", projectId, "tasks"] });
      }
    },
    mutationKey: ["tasks", "rename"] as const,
    onSuccess: (response, _input, _result, context) => {
      replaceProjectTaskInQueryCaches(context.client, response.task, {
        catalog: response.taskCatalog.data,
      });
    },
  });
}

export function taskArchiveMutationOptions(client: Pick<CodexlyClient, "archiveTask">) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.archiveTask(projectId, taskId),
    mutationKey: ["tasks", "archive"] as const,
    onSuccess: (response, { projectId }, _result, context) => {
      cacheRemovedProjectTask(context.client, projectId, response.taskId, response.tasks);
    },
  });
}

export function taskUnarchiveMutationOptions(client: Pick<CodexlyClient, "unarchiveTask">) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.unarchiveTask(projectId, taskId),
    mutationKey: ["tasks", "unarchive"] as const,
    onSuccess: (response, { projectId }, _result, context) => {
      cacheUnarchivedProjectTask(context.client, projectId, response.tasks);
    },
  });
}

export function taskDeleteMutationOptions(client: Pick<CodexlyClient, "deleteTask">) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.deleteTask(projectId, taskId),
    mutationKey: ["tasks", "delete"] as const,
    onSuccess: (response, { projectId }, _result, context) => {
      cacheRemovedProjectTask(context.client, projectId, response.taskId, response.tasks);
    },
  });
}

export function projectRenameMutationOptions(client: Pick<CodexlyClient, "renameProject">) {
  return mutationOptions({
    mutationFn: ({ name, project }: ProjectRenameMutationInput) =>
      client.renameProject(project.id, name, { expectedProject: project }),
    mutationKey: ["projects", "rename"] as const,
    scope: { id: "projects:actions" },
  });
}

export function projectRemoveMutationOptions(client: Pick<CodexlyClient, "removeProject">) {
  return mutationOptions({
    mutationFn: async ({
      projectId,
      ...options
    }: {
      projectId: string;
      permanent: boolean;
      expectedProject?: Project;
    }) => {
      const { permanent } = options;
      if (permanent) savedPromptsStore.assertProjectRemovalWritable(projectId);
      const response = await client.removeProject(projectId, options);
      // 远端确认删除成功后清理本机数据；请求失败时保留原提示词。
      if (permanent) savedPromptsStore.removeProject(projectId);
      return response;
    },
    mutationKey: ["projects", "remove"] as const,
    scope: { id: "projects:actions" },
  });
}

export function capabilitiesQueryOptions(client: Pick<CodexlyClient, "getCapabilities">) {
  return queryOptions({
    queryFn: ({ signal }) => client.getCapabilities({ signal }),
    queryKey: ["capabilities"] as const,
  });
}

export function modelsQueryOptions(client: Pick<CodexlyClient, "listModels">) {
  return queryOptions(engineModelsQuery(client));
}

export function globalSettingsQueryOptions(client: Pick<CodexlyClient, "getGlobalSettings">) {
  return queryOptions(engineSettingsQuery(client));
}

export function globalSettingsMutationOptions(client: Pick<CodexlyClient, "updateGlobalSettings">) {
  return mutationOptions(engineSettingsMutation(client));
}

export function projectOpenCapabilitiesQueryOptions(
  projectId: string,
  client: Pick<CodexlyClient, "getProjectOpenCapabilities">,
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
  client: Pick<CodexlyClient, "listSkills">,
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
  client: Pick<CodexlyClient, "getProjectDefaults">,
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
  client: Pick<CodexlyClient, "updateProjectDefaults">,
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
  client: Pick<CodexlyClient, "updateTaskSettings">,
) {
  return mutationOptions({
    meta: { actionNotification: { successMessage: false } },
    mutationFn: (settings: AgentTaskSettings) =>
      client.updateTaskSettings(projectId, taskId, settings),
    mutationKey: ["projects", projectId, "tasks", taskId, "settings", "update"] as const,
    scope: { id: `task-settings:${projectId}:${taskId}` },
  });
}

export function projectsQueryOptions(client: Pick<CodexlyClient, "listProjects">) {
  return queryOptions({
    queryFn: ({ signal }) => client.listProjects({ signal }),
    queryKey: ["projects"] as const,
  });
}

export function projectReorderMutationOptions(client: Pick<CodexlyClient, "reorderProjects">) {
  return mutationOptions({
    mutationFn: (projectIds: readonly string[]) => client.reorderProjects(projectIds),
    mutationKey: ["projects", "reorder"] as const,
    scope: { id: "projects:reorder" },
  });
}

export {
  projectGitStatusQueryOptions,
  projectGitDetailedStatusQueryOptions,
  projectGitRepositoryStatusQueryOptions,
  projectGitHistoryInfiniteQueryOptions,
  projectCommitMessageMutationOptions,
  projectCommitChangesMutationOptions,
} from "./project-git-queries.js";

export function projectFileTreeQueryOptions(
  projectId: string,
  rootPath: string,
  directoryPath: string | null,
  client: Pick<CodexlyClient, "listProjectFiles">,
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
