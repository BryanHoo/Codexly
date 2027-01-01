import { savedPromptsStore } from "@codexly/ui/core/saved-prompts-store";
import { engineModelsQuery, engineSettingsQuery, engineSettingsMutation } from "@codexly/frontend-core/engine-settings-query";
import type { NativeClient } from "@/platform/native-client-contract.js";
import type {
  AgentProjectDefaults,
} from "@/protocol/index.js";
import { mutationOptions, queryOptions } from "@tanstack/react-query";

import {
  nativeClient,
  type NativeCapabilitiesClient,
  type NativeModelsClient,
  type NativeSettingsClient,
  type NativeSkillsClient,
  type NativeFileTreeReadClient,
  type NativeProjectOpenClient,
  type NativeReadClient,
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

export function taskPinMutationOptions(client: Pick<NativeClient, "pinTask"> = nativeClient) {
  return mutationOptions({
    mutationFn: ({ pinned, projectId, taskId }: TaskPinMutationInput) =>
      client.pinTask(projectId, taskId, pinned),
    mutationKey: ["tasks", "pin"] as const,
  });
}

export function taskRenameMutationOptions(client: Pick<NativeClient, "renameTask"> = nativeClient) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId, title }: TaskRenameMutationInput) =>
      client.renameTask(projectId, taskId, title),
    mutationKey: ["tasks", "rename"] as const,
  });
}

export function taskArchiveMutationOptions(
  client: Pick<NativeClient, "archiveTask"> = nativeClient,
) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.archiveTask(projectId, taskId),
    mutationKey: ["tasks", "archive"] as const,
  });
}

export function taskUnarchiveMutationOptions(
  client: Pick<NativeClient, "unarchiveTask"> = nativeClient,
) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.unarchiveTask(projectId, taskId),
    mutationKey: ["tasks", "unarchive"] as const,
  });
}

export function taskDeleteMutationOptions(client: Pick<NativeClient, "deleteTask"> = nativeClient) {
  return mutationOptions({
    mutationFn: ({ projectId, taskId }: TaskArchiveMutationInput) =>
      client.deleteTask(projectId, taskId),
    mutationKey: ["tasks", "delete"] as const,
  });
}

export function projectRenameMutationOptions(
  client: Pick<NativeClient, "renameProject"> = nativeClient,
) {
  return mutationOptions({
    mutationFn: ({ name, projectId }: ProjectRenameMutationInput) =>
      client.renameProject(projectId, name),
    mutationKey: ["projects", "rename"] as const,
    scope: { id: "projects:actions" },
  });
}

export function projectRemoveMutationOptions(
  client: Pick<NativeClient, "removeProject"> = nativeClient,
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

export function capabilitiesQueryOptions(client: NativeCapabilitiesClient = nativeClient) {
  return queryOptions({
    queryFn: ({ signal }) => client.getCapabilities({ signal }),
    queryKey: ["capabilities"] as const,
  });
}

export function modelsQueryOptions(client: NativeModelsClient = nativeClient,) {
  return queryOptions(engineModelsQuery(client));
}

export function globalSettingsQueryOptions(client: NativeSettingsClient = nativeClient,) {
  return queryOptions(engineSettingsQuery(client));
}

export function globalSettingsMutationOptions(client: NativeSettingsClient = nativeClient,) {
  return mutationOptions(engineSettingsMutation(client));
}

export function projectOpenCapabilitiesQueryOptions(
  projectId: string,
  client: NativeProjectOpenClient = nativeClient,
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
  client: NativeSkillsClient = nativeClient,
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
  client: Pick<NativeClient, "getProjectDefaults"> = nativeClient,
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
  client: Pick<NativeClient, "updateProjectDefaults"> = nativeClient,
) {
  return mutationOptions({
    meta: { actionNotification: { successMessage: false } },
    mutationFn: (settings: AgentProjectDefaults) =>
      client.updateProjectDefaults(projectId, settings),
    mutationKey: ["projects", projectId, "defaults", "update"] as const,
    scope: { id: `project-defaults:${projectId}` },
  });
}

export function projectsQueryOptions(client: NativeReadClient = nativeClient) {
  return queryOptions({
    queryFn: ({ signal }) => client.listProjects({ signal }),
    queryKey: ["projects"] as const,
  });
}

export function projectReorderMutationOptions(
  client: Pick<NativeClient, "reorderProjects"> = nativeClient,
) {
  return mutationOptions({
    mutationFn: (projectIds: readonly string[]) => client.reorderProjects(projectIds),
    mutationKey: ["projects", "reorder"] as const,
    scope: { id: "projects:reorder" },
  });
}

export { projectGitStatusQueryOptions, projectGitDetailedStatusQueryOptions, projectGitRepositoryStatusQueryOptions, projectGitHistoryInfiniteQueryOptions, projectCommitMessageMutationOptions, projectCommitChangesMutationOptions } from "@codexly/workbench/project-git-queries";

export function projectFileTreeQueryOptions(
  projectId: string,
  rootPath: string,
  directoryPath: string | null,
  client: NativeFileTreeReadClient = nativeClient,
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
