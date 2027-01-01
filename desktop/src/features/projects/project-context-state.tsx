import type {ProjectGitStatusCoordinator} from "@codexly/workbench/project-git-status-coordinator";
import { useCompletedTaskPages } from "@codexly/ui/core/completed-task-pages";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type AgentCapabilities,
  type AgentTask,
  type Project,
} from "@/protocol/index.js";
import { useSelectedEngines } from "@codexly/ui/core/engine-selection";
import { combinePinnedTasks, sidebarFilteredTaskQueryOptions } from "@codexly/ui/core/sidebar-filtered-task-pages";
import { useInfiniteQuery, useQueries } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo } from "react";
import type { ProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import type { TaskActivityMap } from "@codexly/client/runtime/task-activity";
import {
  flattenProjectTaskPages,
  projectPinnedTasksQueryOptions,
  type NativeWorkbenchClient,
} from "./project-queries.js";

const emptyTasks: readonly AgentTask[] = [];

export type ProjectTaskListState = Readonly<{
  error: Error | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isPending: boolean;
}>;

export type ProjectTaskPageController = Readonly<{
  fetchNextPage: () => Promise<unknown>;
}>;

export type ProjectTaskQueryResult = Readonly<{
  controller: ProjectTaskPageController;
  state: ProjectTaskListState;
  tasks: readonly AgentTask[];
}>;

const pendingProjectTaskState: ProjectTaskListState = {
  error: null,
  hasNextPage: false,
  isFetchingNextPage: false,
  isPending: true,
};

export async function requestNextProjectTaskPage(
  projectTaskControllers: ReadonlyMap<string, ProjectTaskPageController>,
  projectId: string,
): Promise<void> {
  await projectTaskControllers.get(projectId)?.fetchNextPage();
}

export type ProjectDataContextValue = Readonly<{
  capabilities: AgentCapabilities | undefined;
  client: NativeWorkbenchClient;
  error: Error | null;
  isPending: boolean;
  projectTaskStates: ReadonlyMap<string, ProjectTaskListState>;
  projects: readonly Project[];
  tasks: readonly AgentTask[];
}>;

export type ProjectActionsContextValue = Readonly<{
  addProject: (rootPaths: readonly string[], relinkProjectId?: string) => Promise<Project | undefined>;
  fetchNextProjectTaskPage: (projectId: string) => Promise<void>;
  forgetTask: (projectId: string, taskId: string) => void;
  markTaskRunning: (projectId: string, taskId: string) => void;
  projectRuntime: ProjectRuntimeManager;
  reorderProjects: (projectIds: readonly string[]) => Promise<boolean>;
  removeProject: (projectId: string, permanent: boolean) => Promise<readonly Project[] | undefined>;
  renameProject: (projectId: string, name: string) => Promise<boolean>;
  refreshProjectGitStatus: (projectId: string, rootPath: string) => Promise<void>;
  gitStatusCoordinator: ProjectGitStatusCoordinator;
  retry: () => Promise<void>;
  setExpandedProjectTaskIds: (projectIds: ReadonlySet<string>) => void;
  viewTask: (projectId: string, taskId?: string) => void;
}>;

export type ProjectActivityContextValue = Readonly<{
  isProjectActionPending: boolean;
  isProjectOrderPending: boolean;
  isProjectAddPending: boolean;
  taskActivity: TaskActivityMap;
}>;

export type ProjectRootSelectionContextValue = Readonly<{
  selectedRootIds: ReadonlyMap<string, string>;
  setSelectedProjectRoot: (projectId: string, rootId: string) => void;
}>;

export const ProjectDataContext = createContext<ProjectDataContextValue | undefined>(undefined);
export const ProjectActionsContext = createContext<ProjectActionsContextValue | undefined>(
  undefined,
);
export const ProjectActivityContext = createContext<ProjectActivityContextValue | undefined>(
  undefined,
);
export const ProjectRootSelectionContext = createContext<
  ProjectRootSelectionContextValue | undefined
>(undefined);

export type ProjectTaskQueryProps = Readonly<{
  client: NativeWorkbenchClient;
  onRemove: (projectId: string) => void;
  onUpdate: (projectId: string, result: ProjectTaskQueryResult) => void;
  projectId: string;
}>;

export function ProjectTaskQuery({ client, onRemove, onUpdate, projectId }: ProjectTaskQueryProps) {
  const selectedEngines = useSelectedEngines();
  const engines = useMemo(() => selectedEngines?.slice().sort().join(","), [selectedEngines]);
  // 默认页只读取已启用的 Agent，侧栏复用此结果。
  const query = useInfiniteQuery(sidebarFilteredTaskQueryOptions(client, engines, projectId));
  const tasks = useMemo(() => flattenProjectTaskPages(query.data), [query.data]);

  useEffect(() => {
    onUpdate(projectId, {
      controller: { fetchNextPage: query.fetchNextPage },
      state: {
        error: query.error,
        hasNextPage: query.hasNextPage,
        isFetchingNextPage: query.isFetchingNextPage,
        isPending: engines !== "" && query.isPending,
      },
      tasks,
    });
  }, [
    engines,
    onUpdate,
    projectId,
    query.error,
    query.fetchNextPage,
    query.hasNextPage,
    query.isFetchingNextPage,
    query.isPending,
    tasks,
  ]);

  useEffect(
    () => () => {
      onRemove(projectId);
    },
    [onRemove, projectId],
  );

  return null;
}

export function buildTaskScopeCollections(
  queriedTaskScopeIds: readonly string[],
  projectTaskResults: ReadonlyMap<string, ProjectTaskQueryResult>,
) {
  const tasks = queriedTaskScopeIds.flatMap(
    (projectId) => projectTaskResults.get(projectId)?.tasks ?? emptyTasks,
  );
  const projectTaskStates = new Map(
    queriedTaskScopeIds.map((projectId) => [
      projectId,
      projectTaskResults.get(projectId)?.state ?? pendingProjectTaskState,
    ]),
  );

  return { projectTaskStates, tasks } as const;
}
export function useProjectData() {
  const context = useContext(ProjectDataContext);
  if (context === undefined) {
    throw new Error("useProjectData must be used inside ProjectProvider");
  }
  return context;
}

export function useProjectActions() {
  const context = useContext(ProjectActionsContext);
  if (context === undefined) {
    throw new Error("useProjectActions must be used inside ProjectProvider");
  }
  return context;
}

export function useProjectActivity() {
  const context = useContext(ProjectActivityContext);
  if (context === undefined) {
    throw new Error("useProjectActivity must be used inside ProjectProvider");
  }
  return context;
}

export function useProjectRootSelection() {
  const context = useContext(ProjectRootSelectionContext);
  if (context === undefined) {
    throw new Error("useProjectRootSelection must be used inside ProjectProvider");
  }
  return context;
}


export function useCompletedTasks(projectId: string | null) {
  const { client, projects } = useProjectData();
  return useCompletedTaskPages(client, projects, projectId);
}

export function usePinnedProjectTasks(engines?: string) {
  const { client, projects } = useProjectData();
  const taskScopeIds = [TEMPORARY_TASK_SCOPE_ID, ...projects.map((project) => project.id)];
  // 项目间可并行查询，每个项目只传输一次完整置顶目录。
  return useQueries({
    combine: combinePinnedTasks,
    queries: (engines === "" ? [] : taskScopeIds).map((projectId) =>
      projectPinnedTasksQueryOptions(projectId, client, engines),
    ),
  });
}
