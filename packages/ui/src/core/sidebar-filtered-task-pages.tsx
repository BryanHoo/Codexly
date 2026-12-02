import { PROJECT_TASK_PAGE_SIZE, projectTasksInfiniteQueryOptions } from "@codexly/frontend-core";
import type { AgentTask, AgentTaskPage } from "@codexly/protocol";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, type ReactNode } from "react";

export type SidebarTaskPageClient = Readonly<{
  listTasks: (
    projectId: string,
    options: { engines: string; limit: number; cursor?: string },
    request: { signal: AbortSignal },
  ) => Promise<AgentTaskPage>;
}>;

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
  const query = useInfiniteQuery({
    ...projectTasksInfiniteQueryOptions(scopeId, (cursor, signal) =>
      client.listTasks(
        scopeId,
        { engines, limit: PROJECT_TASK_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) },
        { signal },
      ),
    ),
    // 每组 Agent 有独立的缓存和游标，切换时不会读到旧筛选的任务。
    queryKey: ["projects", scopeId, "tasks", "sidebar-filtered", engines],
    enabled: engines.length > 0,
    gcTime: 30_000,
  });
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
