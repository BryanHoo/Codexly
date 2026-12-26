import { keepPreviousData, queryOptions, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { v4 as createUuid } from "uuid";

import type { ProjectFileSearchPage } from "@codexly/protocol";

interface FileSearchClient {
  searchProjectFiles: (
    project: string,
    root: string,
    query: string,
    session: string,
    options: { signal: AbortSignal; cursor?: string },
  ) => Promise<ProjectFileSearchPage>;
  stopProjectFileSearch: (project: string, root: string, session: string) => Promise<unknown>;
}

export const PROJECT_FILE_SEARCH_DEBOUNCE_MS = 150;

export function projectFileSearchQueryOptions(
  client: FileSearchClient,
  projectId: string,
  rootPath: string,
  sessionId: string,
  query: string,
  enabled: boolean,
  cursor?: string,
) {
  return queryOptions({
    enabled,
    ...(cursor ? {} : { placeholderData: keepPreviousData }),
    queryFn: ({ signal }) =>
      client.searchProjectFiles(projectId, rootPath, query, sessionId, {
        signal,
        ...(cursor ? { cursor } : {}),
      }),
    queryKey: [
      "projects",
      projectId,
      rootPath,
      "file-search",
      sessionId,
      query,
      ...(cursor ? [cursor] : []),
    ] as const,
    staleTime: 30_000,
  });
}

export function stopProjectFileSearchSession(
  client: FileSearchClient,
  projectId: string,
  rootPath: string,
  sessionId: string,
): void {
  // 页面卸载或菜单关闭时连接可能已断开，清理失败不应覆盖用户当前操作。
  void client.stopProjectFileSearch(projectId, rootPath, sessionId).catch(() => undefined);
}

export function useProjectFileSearch(
  client: FileSearchClient,
  projectId: string,
  rootPath: string,
  query: string,
  enabled: boolean,
  resetIndex: (index: number) => void,
) {
  const searchSession = useMemo(
    () => ({ enabled, id: createUuid(), projectId, rootPath }),
    [enabled, projectId, rootPath],
  );
  const sessionId = searchSession.id;
  const [debouncedState, setDebouncedState] = useState({ enabled: false, query });
  useEffect(() => {
    if (!enabled) {
      setDebouncedState((current) =>
        !current.enabled && current.query === query ? current : { enabled: false, query },
      );
      return undefined;
    }
    // 只提交用户停顿后的最终查询，避免候选列表在连续输入时反复切换加载状态。
    const timeout = setTimeout(() => {
      setDebouncedState({ enabled: true, query });
    }, PROJECT_FILE_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timeout);
    };
  }, [enabled, query]);
  useEffect(() => {
    if (!enabled) return undefined;
    return () => {
      stopProjectFileSearchSession(client, projectId, rootPath, sessionId);
    };
  }, [client, enabled, projectId, rootPath, sessionId]);

  const debounceSettled = debouncedState.enabled && debouncedState.query === query;
  // 游标绑定这次菜单和查询，切换项目或关键词时立即从第一页开始。
  const [pages, setPages] = useState({ sessionId, query, cursors: [] as string[] });
  const cursors = pages.sessionId === sessionId && pages.query === query ? pages.cursors : [];
  const result = useQuery(
    projectFileSearchQueryOptions(
      client,
      projectId,
      rootPath,
      sessionId,
      debouncedState.query,
      enabled && debounceSettled,
      cursors.at(-1),
    ),
  );
  const actions: { key: "previousPage" | "nextPage"; run: () => void }[] = [];
  function move(next: string[]) {
    resetIndex(0);
    setPages({ sessionId, query, cursors: next });
  }
  if (cursors.length)
    actions.push({
      key: "previousPage",
      run: () => {
        move(cursors.slice(0, -1));
      },
    });
  const next = result.data?.nextCursor;
  if (next && debounceSettled && !result.isPlaceholderData)
    actions.push({
      key: "nextPage",
      run: () => {
        move([...cursors, next]);
      },
    });
  return { data: result.data, error: result.error, isPending: result.isPending, actions };
}
