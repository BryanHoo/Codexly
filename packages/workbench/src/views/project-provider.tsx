import type { CodexlyClient } from "@codexly/client";
import { TEMPORARY_TASK_SCOPE_ID, type Project, type ProjectPage } from "@codexly/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Context,
  type ReactNode,
} from "react";
import i18n from "i18next";
import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import { reorderProjectPage } from "@codexly/frontend-core/project-page";
import { notifyActionError, notifyActionSuccess } from "../action-notifications.js";
import {
  useProjectRuntime,
  type ProjectRuntimeClient,
  type ProjectRuntimeOptions,
} from "../use-project-runtime.js";
import {
  capabilitiesQueryOptions,
  projectRenameMutationOptions,
  projectReorderMutationOptions,
  projectRemoveMutationOptions,
  projectsQueryOptions,
} from "../project-query-options.js";
import {
  ProjectActionsContext,
  ProjectActivityContext,
  ProjectRootSelectionContext,
  ProjectTaskQuery,
  buildTaskScopeCollections,
  requestNextProjectTaskPage,
  type ProjectActionsContextValue,
  type ProjectActivityContextValue,
  type ProjectDataContextValue,
  type ProjectTaskQueryResult,
  type ProjectRootSelectionContextValue,
} from "./project-context-state.js";

const emptyProjects: readonly Project[] = [];
type ProjectClient = ProjectRuntimeClient &
  Pick<
    CodexlyClient,
    | "listProjects"
    | "getCapabilities"
    | "addProject"
    | "renameProject"
    | "removeProject"
    | "reorderProjects"
    | "listTasks"
  >;
export function ProjectProvider<Client extends ProjectClient>({
  children,
  client,
  dataContext: ProjectDataContext,
  ...runtimeOptions
}: ProjectRuntimeOptions &
  Readonly<{
    children: ReactNode;
    client: Client;
    dataContext: Context<ProjectDataContextValue<Client> | undefined>;
  }>) {
  const queryClient = useQueryClient();
  const [selectedRootIds, setSelectedRootIds] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const selectedRootIdsRef = useRef(selectedRootIds);
  selectedRootIdsRef.current = selectedRootIds;
  const setSelectedProjectRoot = useCallback((projectId: string, rootId: string) => {
    setSelectedRootIds((current) => {
      if (current.get(projectId) === rootId) return current;
      const next = new Map(current);
      next.set(projectId, rootId);
      return next;
    });
  }, []);

  const { gitStatusCoordinator, refreshProjectGitStatus, projectRuntime } = useProjectRuntime(
    client,
    selectedRootIdsRef,
    runtimeOptions,
  );
  const [isProjectAddPending, setIsProjectAddPending] = useState(false);
  const [projectTaskResults, setProjectTaskResults] = useState<
    ReadonlyMap<string, ProjectTaskQueryResult>
  >(() => new Map());

  const [activeProjectId, setActiveProjectId] = useState<string>();
  const [expandedProjectTaskIds, setExpandedProjectTaskIdsState] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const taskActivity = useSyncExternalStore(
    useCallback(
      (listener: () => void) => projectRuntime.subscribeTaskActivity(listener),
      [projectRuntime],
    ),
    useCallback(() => projectRuntime.getTaskActivity(), [projectRuntime]),
    useCallback(() => projectRuntime.getTaskActivity(), [projectRuntime]),
  );
  const capabilitiesQuery = useQuery(capabilitiesQueryOptions(client));
  const projectsQuery = useQuery(projectsQueryOptions(client));
  const { isPending: isProjectOrderPending, mutateAsync: mutateProjectOrder } = useMutation(
    projectReorderMutationOptions(client),
  );
  const { isPending: isProjectRenamePending, mutateAsync: mutateProjectRename } = useMutation(
    projectRenameMutationOptions(client),
  );
  const { isPending: isProjectRemovePending, mutateAsync: mutateProjectRemove } = useMutation(
    projectRemoveMutationOptions(client),
  );
  const addProjectLockRef = useRef(createAsyncActionLock());
  const projectActionLockRef = useRef(createAsyncActionLock());
  const projectOrderLockRef = useRef(createAsyncActionLock());
  const projects = projectsQuery.data?.data ?? emptyProjects;
  const queriedProjectIds = useMemo(() => {
    const projectIds = new Set(expandedProjectTaskIds);
    if (activeProjectId !== undefined) {
      projectIds.add(activeProjectId);
    }
    return projectIds;
  }, [activeProjectId, expandedProjectTaskIds]);
  const queriedProjects = useMemo(
    () => projects.filter((project) => queriedProjectIds.has(project.id)),
    [projects, queriedProjectIds],
  );
  const queriedTaskScopeIds = useMemo(
    () => [TEMPORARY_TASK_SCOPE_ID, ...queriedProjects.map((project) => project.id)],
    [queriedProjects],
  );
  const projectTaskResultsRef = useRef(projectTaskResults);
  projectTaskResultsRef.current = projectTaskResults;
  const updateProjectTaskResult = useCallback(
    (projectId: string, nextResult: ProjectTaskQueryResult) => {
      projectRuntime.rememberTaskTitles(nextResult.tasks);
      setProjectTaskResults((currentResults) => {
        const currentResult = currentResults.get(projectId);
        if (
          currentResult?.tasks === nextResult.tasks &&
          currentResult.fetchNextPage === nextResult.fetchNextPage &&
          currentResult.state.error === nextResult.state.error &&
          currentResult.state.hasNextPage === nextResult.state.hasNextPage &&
          currentResult.state.isFetchingNextPage === nextResult.state.isFetchingNextPage &&
          currentResult.state.isPending === nextResult.state.isPending
        ) {
          return currentResults;
        }
        const nextResults = new Map(currentResults);
        nextResults.set(projectId, nextResult);
        return nextResults;
      });
    },
    [projectRuntime],
  );
  const removeProjectTaskResult = useCallback((projectId: string) => {
    setProjectTaskResults((currentResults) => {
      if (!currentResults.has(projectId)) {
        return currentResults;
      }
      const nextResults = new Map(currentResults);
      nextResults.delete(projectId);
      return nextResults;
    });
  }, []);
  const { projectTaskStates, tasks } = useMemo(
    () => buildTaskScopeCollections(queriedTaskScopeIds, projectTaskResults),
    [projectTaskResults, queriedTaskScopeIds],
  );
  const fetchNextProjectTaskPage = useCallback(
    (projectId: string) => requestNextProjectTaskPage(projectTaskResultsRef.current, projectId),
    [],
  );
  const isPending = projectsQuery.isPending;
  const markTaskRunning = useCallback(
    (projectId: string, taskId: string) => {
      projectRuntime.markTaskRunning(projectId, taskId);
    },
    [projectRuntime],
  );
  const forgetTask = useCallback(
    (projectId: string, taskId: string) => {
      projectRuntime.forgetTask(projectId, taskId);
    },
    [projectRuntime],
  );
  const viewTask = useCallback(
    (projectId: string, taskId?: string) => {
      setActiveProjectId((currentProjectId) =>
        currentProjectId === projectId ? currentProjectId : projectId,
      );
      projectRuntime.viewTask(projectId, taskId);
    },
    [projectRuntime],
  );
  const setExpandedProjectTaskIds = useCallback((projectIds: ReadonlySet<string>) => {
    setExpandedProjectTaskIdsState((currentProjectIds) => {
      if (
        currentProjectIds.size === projectIds.size &&
        [...currentProjectIds].every((projectId) => projectIds.has(projectId))
      ) {
        return currentProjectIds;
      }
      return new Set(projectIds);
    });
  }, []);
  const requestNotificationPermission = useCallback(() => {
    void projectRuntime.requestNotificationPermission();
  }, [projectRuntime]);
  const addProject = useCallback(
    (rootPaths: readonly string[], relinkProjectId?: string) =>
      addProjectLockRef.current.run(async () => {
        setIsProjectAddPending(true);
        try {
          const response = relinkProjectId
            ? await client.addProject(rootPaths, { relinkProjectId })
            : await client.addProject(rootPaths);
          queryClient.setQueryData<ProjectPage>(["projects"], response.projects);
          if (relinkProjectId)
            void queryClient.invalidateQueries({ queryKey: ["projects", relinkProjectId] });
          notifyActionSuccess({ result: relinkProjectId ? "projectRelinked" : "projectAdded" });
          return response.project;
        } catch (error) {
          notifyActionError(error);
          return undefined;
        } finally {
          setIsProjectAddPending(false);
        }
      }),
    [client, queryClient],
  );
  const reorderProjects = useCallback(
    async (projectIds: readonly string[]) =>
      (await projectOrderLockRef.current.run(async () => {
        const currentPage = queryClient.getQueryData<ProjectPage>(["projects"]);
        const optimisticPage = reorderProjectPage(currentPage, projectIds);
        if (optimisticPage === undefined) {
          notifyActionError(
            new Error(i18n.t("errors.reorderProjectChanged", { ns: "conversation" })),
          );
          return false;
        }
        // 拖动释放后立即更新列表；服务端失败时恢复提交前的完整快照。
        queryClient.setQueryData<ProjectPage>(["projects"], optimisticPage);
        try {
          const response = await mutateProjectOrder(projectIds);
          queryClient.setQueryData<ProjectPage>(["projects"], response);
          return true;
        } catch {
          queryClient.setQueryData<ProjectPage>(["projects"], currentPage);
          return false;
        }
      })) ?? false,
    [mutateProjectOrder, queryClient],
  );
  const renameProject = useCallback(
    async (projectId: string, name: string) =>
      (await projectActionLockRef.current.run(async () => {
        try {
          const response = await mutateProjectRename({ name, projectId });
          queryClient.setQueryData<ProjectPage>(["projects"], response.projects);
          return true;
        } catch {
          return false;
        }
      })) ?? false,
    [mutateProjectRename, queryClient],
  );
  const removeProject = useCallback(
    (projectId: string, permanent: boolean) =>
      projectActionLockRef.current.run(async () => {
        try {
          const response = await mutateProjectRemove({ projectId, permanent });
          // 先停止该 Project 的请求和实时连接，再从列表移除，避免旧响应回填缓存。
          await queryClient.cancelQueries({ queryKey: ["projects", projectId] });
          queryClient.removeQueries({ queryKey: ["projects", projectId] });
          gitStatusCoordinator.forgetProject(projectId);
          projectRuntime.forgetProject(projectId);
          const remainingProjects = response.projects.data;
          setSelectedRootIds((current) => {
            if (!current.has(projectId)) return current;
            const next = new Map(current);
            next.delete(projectId);
            return next;
          });
          queryClient.setQueryData<ProjectPage>(["projects"], response.projects);
          return remainingProjects;
        } catch {
          return undefined;
        }
      }),
    [gitStatusCoordinator, mutateProjectRemove, projectRuntime, queryClient],
  );
  const retry = useCallback(async () => {
    await queryClient.invalidateQueries();
  }, [queryClient]);
  const dataValue = useMemo<ProjectDataContextValue<Client>>(
    () => ({
      capabilities: capabilitiesQuery.data,
      client,
      error: capabilitiesQuery.error ?? projectsQuery.error,
      isPending,
      projectTaskStates,
      projects,
      tasks,
    }),
    [
      capabilitiesQuery.data,
      capabilitiesQuery.error,
      client,
      isPending,
      projectTaskStates,
      projects,
      projectsQuery.error,
      tasks,
    ],
  );
  const actionsValue = useMemo<ProjectActionsContextValue>(
    () => ({
      addProject,
      fetchNextProjectTaskPage,
      forgetTask,
      markTaskRunning,
      projectRuntime,
      gitStatusCoordinator,
      refreshProjectGitStatus,
      removeProject,
      renameProject,
      reorderProjects,
      requestNotificationPermission,
      retry,
      setExpandedProjectTaskIds,
      viewTask,
    }),
    [
      addProject,
      fetchNextProjectTaskPage,
      forgetTask,
      markTaskRunning,
      projectRuntime,
      gitStatusCoordinator,
      refreshProjectGitStatus,
      removeProject,
      renameProject,
      reorderProjects,
      requestNotificationPermission,
      retry,
      setExpandedProjectTaskIds,
      viewTask,
    ],
  );
  const activityValue = useMemo<ProjectActivityContextValue>(
    () => ({
      isProjectActionPending: isProjectRenamePending || isProjectRemovePending,
      isProjectOrderPending,
      isProjectAddPending,
      taskActivity,
    }),
    [
      isProjectAddPending,
      isProjectOrderPending,
      isProjectRemovePending,
      isProjectRenamePending,
      taskActivity,
    ],
  );
  const rootSelectionValue = useMemo<ProjectRootSelectionContextValue>(
    () => ({ selectedRootIds, setSelectedProjectRoot }),
    [selectedRootIds, setSelectedProjectRoot],
  );

  return (
    <>
      <ProjectTaskQuery
        client={client}
        onRemove={removeProjectTaskResult}
        onUpdate={updateProjectTaskResult}
        projectId={TEMPORARY_TASK_SCOPE_ID}
      />
      {queriedProjects.map((project) => (
        <ProjectTaskQuery
          client={client}
          key={project.id}
          onRemove={removeProjectTaskResult}
          onUpdate={updateProjectTaskResult}
          projectId={project.id}
        />
      ))}
      <ProjectDataContext.Provider value={dataValue}>
        <ProjectActionsContext.Provider value={actionsValue}>
          <ProjectRootSelectionContext.Provider value={rootSelectionValue}>
            <ProjectActivityContext.Provider value={activityValue}>
              {children}
            </ProjectActivityContext.Provider>
          </ProjectRootSelectionContext.Provider>
        </ProjectActionsContext.Provider>
      </ProjectDataContext.Provider>
    </>
  );
}
