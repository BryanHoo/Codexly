import { useSelectedEngines } from "@codexly/ui/core/engine-selection";
import { searchEngineFilter } from "@codexly/frontend-core/search-engines";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { Project } from "@codexly/protocol";

import type { CodexlyClient } from "./project-query-contracts.js";
import { searchFiles } from "./search-files.js";

export type SearchCategory = "all" | "tasks" | "history" | "files";

// 只发布查询实际改变的字段。React Query 的完整返回对象每次渲染都会变化。
function useSearchPage<T>({ data, isFetching, isError, refetch }: UseQueryResult<T>) {
  return useMemo(
    () => ({ data, isFetching, isError, refetch }),
    [data, isFetching, isError, refetch],
  );
}

export function useGlobalSearch(
  client: CodexlyClient,
  projects: readonly Project[],
  query: string,
  category: SearchCategory,
  archived: boolean,
  composing: boolean,
  taskCursor?: string,
  historyCursor?: string,
  active = true,
  fileCursor?: string,
) {
  const engines = searchEngineFilter(useSelectedEngines());
  const cache = useQueryClient();
  useEffect(() => {
    if (!active) void cache.cancelQueries({ queryKey: ["global-search"] });
  }, [active, cache]);
  const [settled, setSettled] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSettled(query);
    }, 180);
    return () => {
      window.clearTimeout(timer);
    };
  }, [query]);
  const enabled = active && query.length > 0 && query === settled && !composing;
  const common = {
    gcTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: Infinity,
  } as const;
  const tasks = useQuery({
    ...common,
    enabled: enabled && (category === "all" || category === "tasks"),
    queryFn: ({ signal }) =>
      client.searchTasks(
        {
          archived,
          ...(engines === undefined ? {} : { engines }),
          ...(taskCursor === undefined ? {} : { cursor: taskCursor }),
          kind: "tasks",
          query,
        },
        { signal },
      ),
    queryKey: ["global-search", "tasks", query, archived, engines, taskCursor],
  });
  const history = useQuery({
    ...common,
    enabled: enabled && (category === "all" || category === "history"),
    queryFn: ({ signal }) =>
      client.searchTasks(
        {
          archived,
          ...(engines === undefined ? {} : { engines }),
          ...(historyCursor === undefined ? {} : { cursor: historyCursor }),
          kind: "history",
          query,
        },
        { signal },
      ),
    queryKey: ["global-search", "history", query, archived, engines, historyCursor],
  });
  const files = useQuery({
    ...common,
    enabled: enabled && (category === "all" || category === "files"),
    queryFn: ({ signal }) => searchFiles(client, projects, query, signal, fileCursor),
    queryKey: [
      "global-search",
      "files",
      query,
      fileCursor,
      projects.map(({ id, roots }) => [id, roots]),
    ],
  });
  return {
    files: useSearchPage(files),
    history: useSearchPage(history),
    tasks: useSearchPage(tasks),
    waiting: query.length > 0 && !enabled,
  };
}
