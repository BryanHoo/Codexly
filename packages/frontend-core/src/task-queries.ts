import type { CatalogChange } from "@codexly/protocol";

// 目录变化只刷新列表和队列。正在流式输出的详情由快照与事件协议接管，不能被列表刷新覆盖。
export function catalogQueryChanged(key: readonly unknown[], change: CatalogChange): boolean {
  if (key[0] === "application-preferences") return change.reset || change.preferences;
  const tasks = change.reset || change.tasks.length > 0;
  if ((key[0] === "task-board" && key[1] === "completed") || key[0] === "global-search")
    return tasks;
  if (key[0] !== "projects") return false;
  if (key.length === 1) return change.reset || change.projects;
  if (key[2] === "tasks" && key[4] === "queue")
    return (
      change.reset || change.queues.some(([project, task]) => project === key[1] && task === key[3])
    );
  if (!change.reset && !change.tasks.some((id) => id === key[1])) return false;
  return (
    key[2] === "archived-tasks" ||
    (key[2] === "tasks" &&
      (key.length === 3 ||
        ["sidebar-filtered", "search-source", "timeline-recent", "pinned"].some(
          (k) => k === key[3],
        )))
  );
}

export const PROJECT_TASK_PAGE_SIZE = 5;
export const ARCHIVED_TASK_PAGE_SIZE = 20;
export const PROJECT_PINNED_TASKS_KEY = "pinned";
export const TASK_BOARD_COMPLETED_TASKS_QUERY_KEY = ["task-board", "completed"] as const;
export const TASK_SNAPSHOT_GC_TIME_MS = 30_000;

export const taskQueueQueryKey = (projectId: string, taskId: string) =>
  ["projects", projectId, "tasks", taskId, "queue"] as const;

export function archivedProjectTasksQueryOptions<Page>(
  projectId: string,
  cursor: string | undefined,
  searchTerm: string,
  read: (signal: AbortSignal) => Promise<Page>,
) {
  return {
    queryFn: ({ signal }: { signal: AbortSignal }) => read(signal),
    queryKey: ["projects", projectId, "archived-tasks", searchTerm, cursor ?? null] as const,
    refetchOnMount: "always" as const,
  };
}

export function projectTasksInfiniteQueryOptions<Page extends { nextCursor: string | null }>(
  projectId: string,
  read: (cursor: string | undefined, signal: AbortSignal) => Promise<Page>,
) {
  return {
    getNextPageParam: (lastPage: Page, _pages: readonly Page[], lastCursor: string | undefined) =>
      lastPage.nextCursor === null || lastPage.nextCursor === lastCursor
        ? undefined
        : lastPage.nextCursor,
    initialPageParam: undefined,
    queryFn: ({ pageParam, signal }: { pageParam: string | undefined; signal: AbortSignal }) =>
      read(pageParam, signal),
    queryKey: ["projects", projectId, "tasks"] as const,
  };
}

export function taskSnapshotQueryKey(projectId: string, taskId: string) {
  return ["projects", projectId, "tasks", taskId] as const;
}

export function taskSnapshotQueryOptions<Snapshot>(
  projectId: string,
  taskId: string,
  read: (signal: AbortSignal) => Promise<Snapshot>,
) {
  return {
    gcTime: TASK_SNAPSHOT_GC_TIME_MS,
    queryFn: ({ signal }: { signal: AbortSignal }) => read(signal),
    queryKey: taskSnapshotQueryKey(projectId, taskId),
  };
}
