import { TASK_BOARD_COMPLETED_TASKS_QUERY_KEY } from "@codexly/frontend-core/task-queries";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type AgentTask,
  type CompletedTasksCursor,
  type CompletedTasksPage,
  type CompletedTasksQuery,
} from "@codexly/protocol";
import { infiniteQueryOptions, useInfiniteQuery, type InfiniteData } from "@tanstack/react-query";
import { useMemo } from "react";

interface CompletedTasksClient {
  queryCompletedTasks(
    input: CompletedTasksQuery,
    options: { signal: AbortSignal },
  ): Promise<CompletedTasksPage>;
}
type CompletedTasksInfiniteData = InfiniteData<
  CompletedTasksPage,
  CompletedTasksCursor | undefined
>;

export function completedTasksInfiniteQueryOptions(
  projectIds: readonly string[],
  client: CompletedTasksClient,
) {
  return infiniteQueryOptions<
    CompletedTasksPage,
    Error,
    CompletedTasksInfiniteData,
    readonly ["task-board", "completed", readonly string[]],
    CompletedTasksCursor | undefined
  >({
    getNextPageParam: ({ nextCursor }, _pages, previous) => {
      // 仅跟进仍有数据且确实前进的游标，避免异常响应无限加载同一页。
      if (
        !nextCursor ||
        !Object.entries(nextCursor).some(
          ([id, cursor]) => cursor !== null && cursor !== previous?.[id],
        )
      )
        return undefined;
      return nextCursor;
    },
    initialPageParam: undefined,
    queryFn: async ({ pageParam, signal }) => {
      const limit = 100;
      if (projectIds.length <= limit)
        return client.queryCompletedTasks(
          { projectIds, ...(pageParam === undefined ? {} : { cursor: pageParam }) },
          { signal },
        );
      // 临时任务也占一个查询名额。大列表按协议上限分批，只向服务端传本批仍有下一页的游标。
      const active = pageParam
        ? projectIds.filter((id) => typeof pageParam[id] === "string")
        : projectIds;
      const data: CompletedTasksPage["data"] = [];
      const next: Record<string, string | null> = {};
      for (let offset = 0; offset < active.length; offset += limit) {
        const ids = active.slice(offset, offset + limit);
        const cursor =
          pageParam && Object.fromEntries(ids.map((id) => [id, pageParam[id] ?? null]));
        const page = await client.queryCompletedTasks(
          { projectIds: ids, ...(cursor && { cursor }) },
          { signal },
        );
        data.push(...page.data);
        if (page.nextCursor) Object.assign(next, page.nextCursor);
      }
      return { data, nextCursor: Object.keys(next).length ? next : null };
    },
    queryKey: [...TASK_BOARD_COMPLETED_TASKS_QUERY_KEY, projectIds] as const,
  });
}

export function useCompletedTaskPages(
  client: CompletedTasksClient,
  projects: readonly { id: string }[],
  projectId: string | null,
  enabled: boolean,
) {
  const projectIds = useMemo(
    () =>
      projectId === null
        ? [TEMPORARY_TASK_SCOPE_ID, ...projects.map((project) => project.id)]
        : [projectId],
    [projectId, projects],
  );
  const query = useInfiniteQuery({
    ...completedTasksInfiniteQueryOptions(projectIds, client),
    enabled,
  });
  const tasks = useMemo(() => {
    const byId = new Map<string, AgentTask>();
    for (const page of query.data?.pages ?? []) {
      for (const task of page.data) {
        const key = `${task.projectId}\u0000${task.id}`;
        if (!byId.has(key)) byId.set(key, task);
      }
    }
    return [...byId.values()].sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
    );
  }, [query.data]);
  return {
    error: query.error,
    fetchNextPage: query.fetchNextPage,
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    isPending: query.isPending,
    refetch: query.refetch,
    tasks,
  } as const;
}
