import {
  PROJECT_PINNED_TASKS_KEY,
  PROJECT_TASK_PAGE_SIZE,
  projectTasksInfiniteQueryOptions,
} from "@codexly/frontend-core";
import type {
  AgentTask,
  AgentTaskCatalog,
  AgentTaskPage,
  TaskCatalogQuery,
} from "@codexly/protocol";
import { useInfiniteQuery, type UseQueryResult } from "@tanstack/react-query";
import { useMemo, type ReactNode } from "react";

export type SidebarTaskPageClient = Readonly<{
  listTasks: (
    projectId: string,
    options: { engines?: string; limit: number; cursor?: string },
    request: { signal: AbortSignal },
  ) => Promise<AgentTaskPage>;
}>;

export const sidebarFilteredTaskQueryKey = (scopeId: string) =>
  ["projects", scopeId, "tasks", "sidebar-filtered"] as const;

export function sidebarFilteredTaskQueryOptions(
  client: SidebarTaskPageClient,
  engines: string | undefined,
  scopeId: string,
) {
  return {
    ...projectTasksInfiniteQueryOptions(scopeId, (cursor, signal) =>
      client.listTasks(
        scopeId,
        {
          ...(engines === undefined ? {} : { engines }),
          limit: PROJECT_TASK_PAGE_SIZE,
          ...(cursor === undefined ? {} : { cursor }),
        },
        { signal },
      ),
    ),
    // 每组 Agent 有独立的缓存和游标，切换时不会读到旧筛选的任务。
    queryKey:
      engines === undefined
        ? (["projects", scopeId, "tasks"] as const)
        : ([...sidebarFilteredTaskQueryKey(scopeId), engines] as const),
    enabled: engines !== "",
    gcTime: 30_000,
  };
}

export function SidebarFilteredTaskPages({
  client,
  engines,
  scopeId,
  children,
}: Readonly<{
  client: SidebarTaskPageClient;
  engines: string;
  scopeId: string;
  children: (result: {
    tasks: readonly AgentTask[];
    page: {
      error: Error | null;
      hasNextPage: boolean;
      isFetchingNextPage: boolean;
      isPending: boolean;
    };
    fetchNextPage: () => Promise<void>;
  }) => ReactNode;
}>) {
  const query = useInfiniteQuery(sidebarFilteredTaskQueryOptions(client, engines, scopeId));
  const tasks = useMemo(() => {
    const unique = new Map<string, AgentTask>();
    for (const page of query.data?.pages ?? []) {
      for (const task of page.data) {
        if (!unique.has(task.id)) unique.set(task.id, task);
      }
    }
    return [...unique.values()];
  }, [query.data]);
  return children({
    tasks,
    page: {
      error: query.error,
      hasNextPage: query.hasNextPage,
      isFetchingNextPage: query.isFetchingNextPage,
      isPending: engines.length > 0 && query.isPending,
    },
    fetchNextPage: async () => {
      await query.fetchNextPage({ cancelRefetch: false });
    },
  });
}

// 保持 combine 引用稳定，让 useQueries 在结果不变时复用侧栏任务数组。
export function combinePinnedTasks(queries: readonly UseQueryResult<readonly AgentTask[]>[]) {
  return {
    error: queries.find((query) => query.error !== null)?.error ?? null,
    isPending: queries.some((query) => query.isPending),
    tasks: queries.flatMap((query) => query.data ?? []),
  } as const;
}

interface TaskCatalogClient {
  listTaskCatalog(
    projectId: string,
    input: TaskCatalogQuery,
    options?: { signal: AbortSignal },
  ): Promise<AgentTaskCatalog>;
}

async function readProjectTaskCatalog(
  projectId: string,
  client: TaskCatalogClient,
  options: TaskCatalogQuery,
  signal?: AbortSignal,
): Promise<readonly AgentTask[]> {
  // 完整性和去重由共享服务保证，客户端只传递筛选与取消信号。
  const catalog =
    signal === undefined
      ? await client.listTaskCatalog(projectId, options)
      : await client.listTaskCatalog(projectId, options, { signal });
  return catalog.data;
}

export function listProjectTasksForSearch(
  projectId: string,
  client: TaskCatalogClient,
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
  client: TaskCatalogClient,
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
  client: TaskCatalogClient,
  engines?: string,
) {
  return {
    gcTime: 30_000,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      listPinnedProjectTasks(projectId, client, signal, engines),
    queryKey: [
      "projects",
      projectId,
      "tasks",
      PROJECT_PINNED_TASKS_KEY,
      ...(engines === undefined ? [] : ["engines", engines]),
    ] as const,
  };
}
