import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { AgentTask } from "@codexly/protocol";

import type { CodexlyGlobalSearchClient } from "./project-query-contracts.js";

const initialPage = [undefined];

export function useSearchOccurrences(
  client: CodexlyGlobalSearchClient,
  task: AgentTask | null,
  query: string,
  open: boolean,
) {
  const [pagination, setPagination] = useState<{
    cursors: (string | undefined)[];
    key: string;
  }>({ cursors: [undefined], key: "" });
  const key = JSON.stringify([task?.projectId, task?.id, query]);
  const cursors = pagination.key === key ? pagination.cursors : initialPage;
  const targetTask = task;
  const { data, isError, isPending, isFetching, refetch } = useQuery({
    enabled: open && task !== null && query.length > 0,
    gcTime: 30_000,
    queryFn: ({ signal }) => {
      if (targetTask === null) throw new Error("Search task is unavailable");
      return client.searchTaskOccurrences(
        targetTask.projectId,
        targetTask.id,
        query,
        cursors.at(-1),
        { signal },
      );
    },
    queryKey: ["global-search", "occurrences", task?.projectId, task?.id, query, cursors.at(-1)],
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: Infinity,
  });
  return useMemo(
    () => ({
      hasPrevious: cursors.length > 1,
      next: () => {
        setPagination({ cursors: [...cursors, data?.nextCursor ?? undefined], key });
      },
      previous: () => {
        setPagination({ cursors: cursors.slice(0, -1), key });
      },
      results: { data, isError, isPending, isFetching, refetch },
    }),
    [key, cursors, data, isError, isPending, isFetching, refetch],
  );
}
