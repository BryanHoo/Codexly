import type { CodexlyClient } from "@codexly/client";
import type { AgentTask, Project, ProjectPage } from "@codexly/protocol";
import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { i18n } from "../../i18n/i18n.js";
import { patchSidebarTaskCatalog } from "@codexly/ui/core/sidebar-task-catalog-cache";
import {
  PROJECT_PINNED_TASKS_KEY,
  PROJECT_TASK_SEARCH_SOURCE_KEY,
  TASK_BOARD_COMPLETED_TASKS_QUERY_KEY,
  codexlyClient,
  taskQueueQueryKey,
  type ProjectTaskInfiniteData,
  type CompletedTasksInfiniteData,
  type TaskTitleSnapshot,
  type TaskTitleUpdateOptions,
} from "./project-query-contracts.js";

export function invalidateTaskQueue(queryClient: QueryClient, projectId: string, taskId: string) {
  return queryClient.invalidateQueries({
    exact: true,
    queryKey: taskQueueQueryKey(projectId, taskId),
  });
}

export function flattenProjectTaskPages(
  currentData: Pick<ProjectTaskInfiniteData, "pages"> | undefined,
) {
  const taskById = new Map<string, AgentTask>();

  for (const page of currentData?.pages ?? []) {
    for (const task of page.data) {
      // 新页可能与旧页边界重叠，首个较新的 Task 版本优先。
      if (!taskById.has(task.id)) {
        taskById.set(task.id, task);
      }
    }
  }

  return [...taskById.values()];
}

export async function cacheCompletedProjectTask(queryClient: QueryClient, task: AgentTask) {
  const matchingQueryKeys = queryClient
    .getQueriesData<CompletedTasksInfiniteData>({ queryKey: TASK_BOARD_COMPLETED_TASKS_QUERY_KEY })
    .flatMap(([queryKey, currentData]) => {
      const projectIds = queryKey[2];
      return currentData !== undefined &&
        Array.isArray(projectIds) &&
        projectIds.includes(task.projectId)
        ? [queryKey]
        : [];
    });
  await Promise.all(
    matchingQueryKeys.map((queryKey) => queryClient.cancelQueries({ exact: true, queryKey })),
  );
  for (const queryKey of matchingQueryKeys) {
    queryClient.setQueryData<CompletedTasksInfiniteData>(queryKey, (currentData) => {
      if (currentData === undefined || currentData.pages.length === 0) return currentData;
      const pages = currentData.pages.map((page) => ({
        ...page,
        data: page.data.filter((currentTask) => currentTask.id !== task.id),
      }));
      const firstPage = pages[0];
      if (firstPage === undefined) return currentData;
      return {
        ...currentData,
        pages: [{ ...firstPage, data: [task, ...firstPage.data] }, ...pages.slice(1)],
      };
    });
  }
}

export function upsertProjectInPage(
  currentPage: ProjectPage | undefined,
  project: Project,
): ProjectPage {
  if (currentPage === undefined) {
    return { data: [project], nextCursor: null };
  }
  const projectIndex = currentPage.data.findIndex((candidate) => candidate.id === project.id);
  if (projectIndex < 0) {
    return { ...currentPage, data: [...currentPage.data, project] };
  }
  return {
    ...currentPage,
    data: currentPage.data.map((candidate, index) =>
      index === projectIndex ? project : candidate,
    ),
  };
}

export function upsertProjectTaskInInfiniteData(
  currentData: ProjectTaskInfiniteData | undefined,
  task: AgentTask,
): ProjectTaskInfiniteData {
  if (currentData === undefined || currentData.pages.length === 0) {
    return {
      pageParams: [undefined],
      pages: [{ data: [task], nextCursor: null }],
    };
  }

  // Mutation 结果先进入第一页，同时跨页去重并保留服务端 Cursor。
  const pagesWithoutTask = currentData.pages.map((page) => ({
    ...page,
    data: page.data.filter((currentTask) => currentTask.id !== task.id),
  }));
  const firstPage = pagesWithoutTask[0];

  return {
    ...currentData,
    pages: [
      {
        ...firstPage,
        data: [task, ...(firstPage?.data ?? [])],
        nextCursor: firstPage?.nextCursor ?? null,
      },
      ...pagesWithoutTask.slice(1),
    ],
  };
}

export function replaceProjectTaskInInfiniteData(
  currentData: ProjectTaskInfiniteData | undefined,
  task: AgentTask,
): ProjectTaskInfiniteData {
  if (currentData === undefined) {
    return {
      pageParams: [undefined],
      pages: [{ data: [task], nextCursor: null }],
    };
  }

  return {
    ...currentData,
    pages: currentData.pages.map((page) => ({
      ...page,
      data: page.data.map((currentTask) => (currentTask.id === task.id ? task : currentTask)),
    })),
  };
}

export function cacheRenamedProjectTask(
  queryClient: QueryClient,
  task: AgentTask,
  taskCatalog: readonly AgentTask[],
): void {
  patchSidebarTaskCatalog(queryClient, task.projectId, (tasks) =>
    tasks.map((current) => (current.id === task.id ? task : current)),
  );
  // 返回完整权威目录时先撤销旧读取，避免迟到响应恢复旧标题。
  void queryClient.cancelQueries({
    exact: true,
    queryKey: ["projects", task.projectId, "tasks", PROJECT_TASK_SEARCH_SOURCE_KEY],
  });
  // 重命名不改变活动页和固定页顺序，仅替换同一 Task 的展示字段。
  queryClient.setQueryData<ProjectTaskInfiniteData>(
    ["projects", task.projectId, "tasks"],
    (currentData) => replaceProjectTaskInInfiniteData(currentData, task),
  );
  queryClient.setQueryData<readonly AgentTask[]>(
    ["projects", task.projectId, "tasks", PROJECT_PINNED_TASKS_KEY],
    (currentTasks) =>
      currentTasks?.map((currentTask) => (currentTask.id === task.id ? task : currentTask)),
  );
  queryClient.setQueryData(
    ["projects", task.projectId, "tasks", PROJECT_TASK_SEARCH_SOURCE_KEY],
    taskCatalog,
  );
}

export function cachePinnedProjectTask(
  queryClient: QueryClient,
  task: AgentTask,
  pinnedTasks: readonly AgentTask[],
): void {
  const projectTaskQueryKey = ["projects", task.projectId, "tasks"] as const;
  queryClient.setQueryData<ProjectTaskInfiniteData>(projectTaskQueryKey, (currentData) =>
    replaceProjectTaskInInfiniteData(currentData, task),
  );
  queryClient.setQueryData([...projectTaskQueryKey, PROJECT_PINNED_TASKS_KEY], pinnedTasks);
  patchSidebarTaskCatalog(queryClient, task.projectId, (tasks) =>
    tasks.map((current) => (current.id === task.id ? task : current)),
  );
}

function deriveStartedTaskTitle(
  snapshot: TaskTitleSnapshot,
  options: TaskTitleUpdateOptions = {},
): string | undefined {
  // 实时 Delta 已确认回复开始时，不等待可能落后一拍的 HTTP Snapshot 补入 Assistant Item。
  const hasAssistantReply =
    options.assistantReplyStarted === true ||
    snapshot.turns.some((turn) =>
      turn.items.some((item) => item.type === "message" && item.role === "assistant"),
    );
  if (!hasAssistantReply) {
    return undefined;
  }
  if (snapshot.title !== "新聊天") {
    return snapshot.title;
  }

  for (const turn of snapshot.turns) {
    for (const item of turn.items) {
      if (item.type !== "message" || item.role !== "user") {
        continue;
      }
      const firstLine = item.text.trim().split(/\r?\n/u)[0]?.trim();
      if (firstLine) {
        return firstLine;
      }
      const skillName = item.skills?.[0]?.name;
      if (skillName !== undefined) {
        return skillName;
      }
      const attachmentName = item.attachments?.[0]?.name;
      if (attachmentName !== undefined) {
        return attachmentName;
      }
    }
  }
  return i18n.t("taskTitle.replying", { ns: "conversation" });
}

export function updateNewTaskTitleFromSnapshotInInfiniteData(
  currentData: ProjectTaskInfiniteData | undefined,
  snapshot: TaskTitleSnapshot,
  options: TaskTitleUpdateOptions = {},
): ProjectTaskInfiniteData | undefined {
  if (currentData === undefined) {
    return undefined;
  }
  const pages = currentData.pages.map((page) => {
    const data = updateNewTaskTitleFromSnapshotInTasks(page.data, snapshot, options);
    if (data === page.data) {
      return page;
    }
    return { ...page, data };
  });
  const hasChanged = pages.some((page, pageIndex) => page !== currentData.pages[pageIndex]);
  return hasChanged ? { ...currentData, pages } : currentData;
}

export function updateNewTaskTitleFromSnapshotInTasks(
  currentTasks: readonly AgentTask[],
  snapshot: TaskTitleSnapshot,
  options: TaskTitleUpdateOptions = {},
): readonly AgentTask[] {
  const title = deriveStartedTaskTitle(snapshot, options);
  if (title === undefined) {
    return currentTasks;
  }
  const taskIndex = currentTasks.findIndex(
    (task) =>
      task.id === snapshot.id && task.projectId === snapshot.projectId && task.title === "新聊天",
  );
  if (taskIndex < 0) {
    return currentTasks;
  }
  return currentTasks.map((task, index) =>
    index === taskIndex ? { ...task, title, updatedAt: snapshot.updatedAt } : task,
  );
}

export function updateTaskTitleInProjectListCaches(
  queryClient: QueryClient,
  snapshot: TaskTitleSnapshot,
  options: TaskTitleUpdateOptions,
) {
  patchSidebarTaskCatalog(queryClient, snapshot.projectId, (tasks) =>
    updateNewTaskTitleFromSnapshotInTasks(tasks, snapshot, options).map((task) =>
      task.id === snapshot.id ? { ...task, updatedAt: snapshot.updatedAt } : task,
    ),
  );
  queryClient.setQueryData<ProjectTaskInfiniteData>(
    ["projects", snapshot.projectId, "tasks"],
    (currentData) => updateNewTaskTitleFromSnapshotInInfiniteData(currentData, snapshot, options),
  );
  queryClient.setQueryData<readonly AgentTask[]>(
    ["projects", snapshot.projectId, "tasks", PROJECT_PINNED_TASKS_KEY],
    (currentTasks) =>
      currentTasks === undefined
        ? undefined
        : updateNewTaskTitleFromSnapshotInTasks(currentTasks, snapshot, options),
  );
}

export function removeProjectTaskFromInfiniteData(
  currentData: ProjectTaskInfiniteData | undefined,
  taskId: string,
): ProjectTaskInfiniteData | undefined {
  if (currentData === undefined) {
    return undefined;
  }

  return {
    ...currentData,
    pages: currentData.pages.map((page) => ({
      ...page,
      data: page.data.filter((task) => task.id !== taskId),
    })),
  };
}

async function readProjectTaskCatalog(
  projectId: string,
  client: Pick<CodexlyClient, "listTaskCatalog">,
  options: Readonly<{ engines?: string; pinned?: true }>,
  signal?: AbortSignal,
): Promise<readonly AgentTask[]> {
  // 完整性和去重由 Node 保证，浏览器仅消费目录并保留查询取消语义。
  const catalog =
    signal === undefined
      ? await client.listTaskCatalog(projectId, options)
      : await client.listTaskCatalog(projectId, options, { signal });
  return catalog.data;
}

export function listProjectTasksForSearch(
  projectId: string,
  client: Pick<CodexlyClient, "listTaskCatalog">,
  signal?: AbortSignal,
  engines?: string,
) {
  return readProjectTaskCatalog(
    projectId,
    client,
    engines === undefined ? {} : { engines },
    signal,
  );
}

export function listPinnedProjectTasks(
  projectId: string,
  client: Pick<CodexlyClient, "listTaskCatalog">,
  signal?: AbortSignal,
  engines?: string,
) {
  return readProjectTaskCatalog(
    projectId,
    client,
    { pinned: true, ...(engines === undefined ? {} : { engines }) },
    signal,
  );
}

export function projectPinnedTasksQueryOptions(
  projectId: string,
  client: Pick<CodexlyClient, "listTaskCatalog"> = codexlyClient,
  engines?: string,
) {
  return queryOptions({
    gcTime: 30_000,
    queryFn: ({ signal }) => listPinnedProjectTasks(projectId, client, signal, engines),
    queryKey: [
      "projects",
      projectId,
      "tasks",
      PROJECT_PINNED_TASKS_KEY,
      ...(engines === undefined ? [] : ["engines", engines]),
    ] as const,
  });
}

export function projectTaskSearchSourceQueryOptions(
  projectId: string,
  enabled: boolean,
  client: Pick<CodexlyClient, "listTaskCatalog"> = codexlyClient,
) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) => listProjectTasksForSearch(projectId, client, signal),
    queryKey: ["projects", projectId, "tasks", PROJECT_TASK_SEARCH_SOURCE_KEY] as const,
  });
}

export async function removeArchivedProjectTaskAndRefill(
  queryClient: QueryClient,
  projectId: string,
  taskId: string,
): Promise<void> {
  patchSidebarTaskCatalog(queryClient, projectId, (tasks) =>
    tasks.filter((task) => task.id !== taskId),
  );
  const projectTaskQueryKey = ["projects", projectId, "tasks"] as const;
  queryClient.setQueryData<ProjectTaskInfiniteData>(projectTaskQueryKey, (currentData) =>
    removeProjectTaskFromInfiniteData(currentData, taskId),
  );
  queryClient.setQueryData<readonly AgentTask[]>(
    [...projectTaskQueryKey, PROJECT_PINNED_TASKS_KEY],
    (currentTasks) => currentTasks?.filter((task) => task.id !== taskId),
  );

  // 归档会改变服务端 Cursor 边界，重新校准活动页才能稳定补足最近 5 项。
  await Promise.all([
    queryClient.invalidateQueries({ exact: true, queryKey: projectTaskQueryKey }),
    queryClient.invalidateQueries({ queryKey: [...projectTaskQueryKey, "sidebar-filtered"] }),
  ]);
}

export function cacheRemovedProjectTask(
  queryClient: QueryClient,
  projectId: string,
  taskId: string,
  tasks: ProjectTaskInfiniteData["pages"][number],
): void {
  patchSidebarTaskCatalog(queryClient, projectId, (tasks) =>
    tasks.filter((task) => task.id !== taskId),
  );
  const projectTaskQueryKey = ["projects", projectId, "tasks"] as const;
  queryClient.setQueryData<ProjectTaskInfiniteData>(projectTaskQueryKey, {
    pageParams: [undefined],
    pages: [tasks],
  });
  queryClient.setQueryData<readonly AgentTask[]>(
    [...projectTaskQueryKey, PROJECT_PINNED_TASKS_KEY],
    (currentTasks) => currentTasks?.filter((task) => task.id !== taskId),
  );
}

export function cacheUnarchivedProjectTask(
  queryClient: QueryClient,
  projectId: string,
  tasks: ProjectTaskInfiniteData["pages"][number],
): void {
  const projectTaskQueryKey = ["projects", projectId, "tasks"] as const;
  queryClient.setQueryData<ProjectTaskInfiniteData>(projectTaskQueryKey, {
    pageParams: [undefined],
    pages: [tasks],
  });

  // 恢复会改变完整目录，不能由单个 Task 推断置顶与搜索排序。
  void queryClient.invalidateQueries({ queryKey: [...projectTaskQueryKey, "sidebar-filtered"] });
  queryClient.removeQueries({
    exact: true,
    queryKey: [...projectTaskQueryKey, PROJECT_PINNED_TASKS_KEY],
  });
  queryClient.removeQueries({
    exact: true,
    queryKey: [...projectTaskQueryKey, PROJECT_TASK_SEARCH_SOURCE_KEY],
  });
}

export function reorderProjectPage(
  currentPage: ProjectPage | undefined,
  projectIds: readonly string[],
): ProjectPage | undefined {
  if (currentPage === undefined) {
    return undefined;
  }
  if (
    currentPage.data.length !== projectIds.length ||
    new Set(projectIds).size !== projectIds.length
  ) {
    return undefined;
  }
  const projectById = new Map(currentPage.data.map((project) => [project.id, project]));
  const reorderedProjects = projectIds.flatMap((projectId) => {
    const project = projectById.get(projectId);
    return project === undefined ? [] : [project];
  });
  if (reorderedProjects.length !== currentPage.data.length) {
    return undefined;
  }
  return { ...currentPage, data: reorderedProjects };
}
