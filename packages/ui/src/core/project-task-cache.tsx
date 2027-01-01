import { PROJECT_PINNED_TASKS_KEY, taskQueueQueryKey } from "@codexly/frontend-core/task-queries";
import type { AgentTask, AgentTaskPage } from "@codexly/protocol";
import {
  patchSidebarTaskCatalog,
  upsertProjectTaskInInfiniteData,
  upsertSidebarTaskCatalog,
  type CatalogCacheClient,
  type ProjectTaskInfiniteData,
} from "./sidebar-task-catalog-cache.js";

export function invalidateTaskQueue(
  queryClient: CatalogCacheClient,
  projectId: string,
  taskId: string,
) {
  return queryClient.invalidateQueries({
    exact: true,
    queryKey: taskQueueQueryKey(projectId, taskId),
  });
}

export async function cacheCreatedProjectTask(queryClient: CatalogCacheClient, task: AgentTask) {
  upsertSidebarTaskCatalog(queryClient, task);
  const projectTasksQueryKey = ["projects", task.projectId, "tasks"] as const;

  // 先终止创建前发出的旧列表请求，避免其响应覆盖刚写入的新 Task。
  await queryClient.cancelQueries({ exact: true, queryKey: projectTasksQueryKey });
  queryClient.setQueryData<ProjectTaskInfiniteData>(projectTasksQueryKey, (currentData) =>
    upsertProjectTaskInInfiniteData(currentData, task),
  );
  void queryClient.invalidateQueries({ queryKey: ["global-search"], refetchType: "none" });
}

export function replaceProjectTaskInInfiniteData(
  currentData: ProjectTaskInfiniteData,
  task: AgentTask,
): ProjectTaskInfiniteData {
  return {
    ...currentData,
    pages: currentData.pages.map((page) => ({
      ...page,
      data: page.data.map((currentTask) => (currentTask.id === task.id ? task : currentTask)),
    })),
  };
}

/** 修改展示字段不改变时间线顺序。两端均优先采用随操作返回的完整列表。 */
export function replaceProjectTaskInQueryCaches(
  client: CatalogCacheClient,
  task: AgentTask,
  lists?: { catalog?: readonly AgentTask[]; pinned?: readonly AgentTask[] },
) {
  const key = ["projects", task.projectId, "tasks"];
  const replace = (tasks: readonly AgentTask[]) =>
    tasks.map((current) => (current.id === task.id ? task : current));
  // 写回执先于旧读取到达时，须同时取消任务首屏和目录请求；否则已确认的改名会被旧页覆盖。
  void client.cancelQueries({ exact: true, queryKey: key });
  patchSidebarTaskCatalog(client, task.projectId, replace);
  if (lists?.catalog)
    client.setQueryData<readonly AgentTask[]>([...key, "search-source"], () => lists.catalog);
  client.setQueryData<ProjectTaskInfiniteData>(
    key,
    (current) => current && replaceProjectTaskInInfiniteData(current, task),
  );
  // 从时间线直接操作时首屏可能还没加载。单条回执无法推断完整分页和游标。
  if (client.getQueryData(key) === undefined)
    void client.invalidateQueries({ exact: true, queryKey: key });
  const pinnedKey = [...key, PROJECT_PINNED_TASKS_KEY];
  void client.cancelQueries({ exact: true, queryKey: pinnedKey });
  client.setQueryData<readonly AgentTask[]>(pinnedKey, (current) => {
    if (lists?.pinned) return lists.pinned;
    if (!current) return undefined;
    if (!task.pinned) return current.filter((item) => item.id !== task.id);
    if (current.some((item) => item.id === task.id)) return replace(current);
    // 首次置顶按目录的更新时间降序插入，不能把旧任务当成刚产生了新消息。
    const index = current.findIndex(
      (item) =>
        Date.parse(item.updatedAt) < Date.parse(task.updatedAt) ||
        (item.updatedAt === task.updatedAt && item.id < task.id),
    );
    return index < 0
      ? [...current, task]
      : [...current.slice(0, index), task, ...current.slice(index)];
  });
  if (!lists?.pinned && client.getQueryData(pinnedKey) === undefined)
    void client.invalidateQueries({ exact: true, queryKey: pinnedKey });
  void client.invalidateQueries({ queryKey: ["global-search"], refetchType: "none" });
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

export function cacheRemovedProjectTask(
  client: CatalogCacheClient,
  projectId: string,
  taskId: string,
  page?: AgentTaskPage,
) {
  const key = ["projects", projectId, "tasks"];
  const pinnedKey = [...key, PROJECT_PINNED_TASKS_KEY];
  void client.cancelQueries({ exact: true, queryKey: key });
  void client.cancelQueries({ exact: true, queryKey: pinnedKey });
  patchSidebarTaskCatalog(client, projectId, (tasks) => tasks.filter((task) => task.id !== taskId));
  client.setQueryData<ProjectTaskInfiniteData>(key, (current) =>
    page
      ? { pageParams: [undefined], pages: [page] }
      : removeProjectTaskFromInfiniteData(current, taskId),
  );
  client.setQueryData<readonly AgentTask[]>(pinnedKey, (current) =>
    current?.filter((task) => task.id !== taskId),
  );
  if (client.getQueryData(pinnedKey) === undefined)
    void client.invalidateQueries({ exact: true, queryKey: pinnedKey });
  void client.invalidateQueries({ queryKey: ["global-search"], refetchType: "none" });
  void client.invalidateQueries({ queryKey: [...key, "sidebar-filtered"] });
}

export async function removeArchivedProjectTaskAndRefill(
  client: CatalogCacheClient,
  projectId: string,
  taskId: string,
): Promise<void> {
  cacheRemovedProjectTask(client, projectId, taskId);
  // 未随操作返回首屏时，重新校准归档后变化的分页边界。
  await client.invalidateQueries({ exact: true, queryKey: ["projects", projectId, "tasks"] });
}

export function cacheUnarchivedProjectTask(
  client: CatalogCacheClient & {
    removeQueries(filters: {
      exact: boolean;
      queryKey: readonly unknown[];
      type: "inactive";
    }): void;
  },
  projectId: string,
  page?: AgentTaskPage,
) {
  const key = ["projects", projectId, "tasks"];
  if (page) {
    void client.cancelQueries({ exact: true, queryKey: key });
    client.setQueryData<ProjectTaskInfiniteData>(key, () => ({
      pageParams: [undefined],
      pages: [page],
    }));
  } else void client.invalidateQueries({ exact: true, queryKey: key });
  // 恢复不能假定任务排在第一页。清除离线目录，活动查询按服务端排序补齐。
  for (const suffix of [
    "search-source",
    PROJECT_PINNED_TASKS_KEY,
    "sidebar-filtered",
    "timeline-recent",
  ]) {
    const queryKey = [...key, suffix];
    void client.cancelQueries({ exact: false, queryKey });
    client.removeQueries({ exact: false, queryKey, type: "inactive" });
    void client.invalidateQueries({ queryKey });
  }
  void client.invalidateQueries({ queryKey: ["global-search"], refetchType: "none" });
}
