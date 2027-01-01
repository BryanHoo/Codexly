import {
  TEMPORARY_TASK_SCOPE_ID,
  type Project,
  type AgentTaskPage,
  type ProjectPage,
} from "@codexly/protocol";
import type { QueryClient, InfiniteData } from "@tanstack/react-query";

import type {
  ProjectGitActivityReason,
  ProjectGitStatusCoordinator,
} from "./project-git-status-coordinator.js";
import { resolveProjectRootFromSelections } from "@codexly/frontend-core/project-root-selection";

type GitStatusCoordinator = Pick<
  ProjectGitStatusCoordinator,
  "handleActivity" | "handleGitMetadataChanged"
>;

export function createCachedProjectGitRuntimeHandlers(
  coordinator: GitStatusCoordinator,
  queryClient: QueryClient,
  getSelectedRootIds: () => ReadonlyMap<string, string>,
) {
  return createProjectGitRuntimeHandlers({
    coordinator,
    getSelectedRootIds,
    getProject: (projectId) =>
      queryClient
        .getQueryData<ProjectPage>(["projects"])
        ?.data.find((project) => project.id === projectId),
    getTaskWorkspacePath: (projectId, taskId) => {
      const cached = queryClient.getQueryData<string>([
        "projects",
        projectId,
        "task-workspace-paths",
        taskId,
      ]);
      if (cached !== undefined) return cached;
      const tasks = queryClient.getQueryData<InfiniteData<AgentTaskPage, string | undefined>>([
        "projects",
        projectId,
        "tasks",
      ]);
      if (!tasks) return undefined;
      for (const page of tasks.pages) {
        const task = page.data.find((task) => task.id === taskId);
        if (task) return task.workspacePath;
      }
      return undefined;
    },
  });
}

type ProjectGitRuntimeHandlerOptions = Readonly<{
  coordinator: GitStatusCoordinator;
  getProject: (projectId: string) => Pick<Project, "id" | "roots"> | undefined;
  getSelectedRootIds: () => ReadonlyMap<string, string>;
  getTaskWorkspacePath?: (projectId: string, taskId: string) => string | undefined;
}>;

export function createProjectGitRuntimeHandlers(options: ProjectGitRuntimeHandlerOptions) {
  const resolveRoot = (projectId: string) =>
    resolveProjectRootFromSelections(options.getProject(projectId), options.getSelectedRootIds());

  return {
    onProjectGitActivity(
      projectId: string,
      taskId: string,
      reason: ProjectGitActivityReason,
    ): void {
      if (projectId === TEMPORARY_TASK_SCOPE_ID) return;
      const project = options.getProject(projectId);
      const workspacePath = options.getTaskWorkspacePath?.(projectId, taskId);
      // 普通任务仍跟随用户选中的 Project root；只有外部 worktree 固定目录。
      const rootPath =
        workspacePath !== undefined && !project?.roots.some((root) => root.path === workspacePath)
          ? workspacePath
          : resolveRoot(projectId)?.path;
      if (rootPath !== undefined) {
        options.coordinator.handleActivity(projectId, rootPath, taskId, reason);
      }
    },
    onProjectGitMetadataChanged(projectId: string, rootPath: string): void {
      const root = resolveRoot(projectId);
      if (root?.path === rootPath) {
        options.coordinator.handleGitMetadataChanged(projectId, rootPath);
      }
    },
  } as const;
}
