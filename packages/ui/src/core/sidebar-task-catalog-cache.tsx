import {
  PROJECT_PINNED_TASKS_KEY,
  TASK_BOARD_COMPLETED_TASKS_QUERY_KEY,
} from "@codexly/frontend-core/task-queries";
import type { AgentTask, AgentTaskPage, CompletedTasksPage } from "@codexly/protocol";
import { sidebarFilteredTaskQueryKey } from "./sidebar-filtered-task-pages.js";

type FilteredPages = Readonly<{
  pages: readonly AgentTaskPage[];
  pageParams: readonly (string | undefined)[];
}>;

// 只约束所需方法，避免两端 NodeNext/Bundler 的 QueryClient 私有类型跨包耦合。
export interface CatalogCacheClient {
  cancelQueries(filters: { exact: boolean; queryKey: readonly unknown[] }): Promise<unknown>;
  invalidateQueries(filters: {
    exact?: boolean;
    queryKey: readonly unknown[];
    refetchType?: "none";
  }): Promise<unknown>;
  getQueriesData<T>(filters: {
    queryKey: readonly unknown[];
  }): [readonly unknown[], T | undefined][];
  getQueryData(key: readonly unknown[]): unknown;
  setQueryData<T>(
    key: readonly unknown[],
    updater: (current: T | undefined) => T | undefined,
  ): unknown;
}

/** 仅更新已存在的完整目录；取消旧读取，防止迟到响应覆盖已确认的任务操作。 */
export function patchSidebarTaskCatalog(
  client: CatalogCacheClient,
  projectId: string,
  update: (tasks: readonly AgentTask[]) => readonly AgentTask[],
  insertedTask?: AgentTask,
): void {
  // 新任务只写入匹配的第一页。已有任务就地更新，保留各页的服务端游标。
  const filteredPages = client.getQueriesData<FilteredPages>({
    queryKey: sidebarFilteredTaskQueryKey(projectId),
  });
  for (const [key, cached] of filteredPages) {
    if (!cached) {
      // 筛选首屏同样可能仍在途。只重启有观察者的读取，不能让旧响应复活移除的任务。
      void client.cancelQueries({ exact: true, queryKey: key });
      void client.invalidateQueries({ exact: true, queryKey: key });
      continue;
    }
    const engines = key[4];
    if (
      insertedTask !== undefined &&
      (typeof engines !== "string" || !engines.split(",").includes(insertedTask.engine ?? "codex"))
    ) {
      continue;
    }
    const pages = cached.pages.map((page, index) => {
      const data =
        insertedTask !== undefined && index > 0
          ? page.data.filter((task) => task.id !== insertedTask.id)
          : update(page.data);
      return data.length === page.data.length && data.every((task, i) => task === page.data[i])
        ? page
        : { ...page, data: [...data] };
    });
    if (pages.every((page, index) => page === cached.pages[index])) continue;
    void client.cancelQueries({ exact: true, queryKey: key });
    client.setQueryData<FilteredPages>(key, () => ({ ...cached, pages }));
  }
  invalidateSidebarTimelineRecent(client, projectId);
  const queryKey = ["projects", projectId, "tasks", "search-source"];
  void client.cancelQueries({ exact: true, queryKey });
  client.setQueryData<readonly AgentTask[]>(queryKey, (tasks) =>
    tasks === undefined ? undefined : update(tasks),
  );
  // 首次目录尚未返回时不能构造局部数据；重新启动活动查询，避免取消后永久停留在加载中。
  if (client.getQueryData(queryKey) === undefined)
    void client.invalidateQueries({ exact: true, queryKey });
}

/** 近期查询与完整目录分开缓存；写操作后只校准已启用的近期观察器，不提前读取历史。 */
export function invalidateSidebarTimelineRecent(
  client: CatalogCacheClient,
  projectId: string,
): void {
  // 变更任务后刷新对应的筛选列表，不改写服务端的分页边界。
  for (const suffix of [["timeline-recent"], ["search-source", "engines"], ["pinned", "engines"]]) {
    const queryKey = ["projects", projectId, "tasks", ...suffix];
    void client.cancelQueries({ exact: false, queryKey });
    void client.invalidateQueries({ exact: false, queryKey });
  }
}

export function upsertSidebarTaskCatalog(client: CatalogCacheClient, task: AgentTask): void {
  patchSidebarTaskCatalog(
    client,
    task.projectId,
    (tasks) => [task, ...tasks.filter((current) => current.id !== task.id)],
    task,
  );
}

export interface ProjectTaskInfiniteData {
  pages: AgentTaskPage[];
  pageParams: (string | undefined)[];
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

function promoteStartedTaskInTasks(
  currentTasks: readonly AgentTask[] | undefined,
  taskId: string,
  updatedAt: string,
): readonly AgentTask[] | undefined {
  if (currentTasks === undefined) {
    return undefined;
  }
  const task = currentTasks.find((currentTask) => currentTask.id === taskId);
  return task === undefined
    ? currentTasks
    : [{ ...task, updatedAt }, ...currentTasks.filter((currentTask) => currentTask.id !== taskId)];
}

export async function refreshStartedProjectTask(
  queryClient: CatalogCacheClient,
  projectId: string,
  taskId: string,
  updatedAt: string,
): Promise<void> {
  patchSidebarTaskCatalog(
    queryClient,
    projectId,
    (tasks) => promoteStartedTaskInTasks(tasks, taskId, updatedAt) ?? tasks,
  );
  const projectTasksQueryKey = ["projects", projectId, "tasks"] as const;
  await queryClient.cancelQueries({ exact: true, queryKey: projectTasksQueryKey });
  const startedTask = flattenProjectTaskPages(
    queryClient.getQueryData(projectTasksQueryKey) as ProjectTaskInfiniteData | undefined,
  ).find((currentTask) => currentTask.id === taskId);

  // 先跨页置顶，避免等待 thread/list 往返；随后由权威首屏顺序校准分页 Cursor。
  queryClient.setQueryData<ProjectTaskInfiniteData>(projectTasksQueryKey, (currentData) => {
    return startedTask === undefined
      ? currentData
      : upsertProjectTaskInInfiniteData(currentData, { ...startedTask, updatedAt });
  });
  queryClient.setQueryData<readonly AgentTask[]>(
    [...projectTasksQueryKey, PROJECT_PINNED_TASKS_KEY],
    (currentTasks) => promoteStartedTaskInTasks(currentTasks, taskId, updatedAt),
  );
  await queryClient.invalidateQueries({ exact: true, queryKey: projectTasksQueryKey });
  if (startedTask === undefined) {
    return;
  }
  queryClient.setQueryData<ProjectTaskInfiniteData>(projectTasksQueryKey, (currentData) => {
    const refreshedTaskExists = flattenProjectTaskPages(currentData).some(
      (currentTask) => currentTask.id === taskId,
    );
    // thread/list 可能短暂落后于 thread/start，不能让旧页移除已确认运行的 Task。
    return refreshedTaskExists
      ? currentData
      : upsertProjectTaskInInfiniteData(currentData, { ...startedTask, updatedAt });
  });
}

export async function cacheCompletedProjectTask(queryClient: CatalogCacheClient, task: AgentTask) {
  const matchingQueryKeys = queryClient
    .getQueriesData<{ pages: CompletedTasksPage[] }>({
      queryKey: TASK_BOARD_COMPLETED_TASKS_QUERY_KEY,
    })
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
    queryClient.setQueryData<{ pages: CompletedTasksPage[] }>(queryKey, (currentData) => {
      if (currentData === undefined || currentData.pages.length === 0) return currentData;
      const pages = currentData.pages.map((page) => ({
        ...page,
        data: page.data.filter(
          (currentTask) => currentTask.id !== task.id || currentTask.projectId !== task.projectId,
        ),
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
