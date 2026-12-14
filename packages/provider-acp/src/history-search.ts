import {
  checkSearchCancellation,
  searchQuery,
  searchTextMatches,
  searchTextSnippet,
  type AgentCancellationSignal,
  type AgentTaskScope,
  type LocalCatalogStore,
  type LocalTask,
} from "@codexly/core";
import {
  isAgentEngine,
  type SearchOccurrencesPage,
  type SearchOccurrencesQuery,
} from "@codexly/protocol";
import type { AcpAgentHandle, AcpAgentLauncher } from "./agent-launcher.js";
import type { AcpHistory } from "./history.js";
import { AcpAgentProvider } from "./provider.js";
import { AcpProviderRouting } from "./provider-routing.js";
import type { AcpSettingsStore } from "./settings-store.js";
import { codexResumeProvider } from "./codex-session-routing.js";

/** 冷搜索用短连接回放正文，调用方在建立搜索游标前应持续持有历史缓存。 */
export async function replayAcpHistoryForSearch(
  task: LocalTask,
  source: {
    history: AcpHistory;
    store: LocalCatalogStore;
    settings: AcpSettingsStore;
    launch: AcpAgentLauncher;
  },
  signal: AbortSignal,
): Promise<void> {
  const engine = task.provider;
  if (!isAgentEngine(engine)) throw new Error("未知 ACP 搜索引擎");
  const scope: AgentTaskScope = {
    id: task.projectId ?? "temporary",
    kind: task.projectId === null ? "temporary" : "project",
    rootPath: task.cwd,
    runtimeWorkspaceRoots: [task.cwd],
  };
  const replay = async (previous?: string) => {
    signal.throwIfAborted();
    let handle: AcpAgentHandle | undefined;
    const stop = () => {
      void handle?.close().catch(() => undefined);
    };
    const provider = new AcpAgentProvider(
      engine,
      scope,
      source.store,
      source.history,
      async (callbacks) => {
        handle = await new AcpProviderRouting(engine, source.settings).launchTask(
          async (options) => {
            handle = await source.launch(engine, scope, callbacks, options);
            return handle;
          },
          previous,
          signal,
        );
        return handle.connection;
      },
    );
    signal.addEventListener("abort", stop, { once: true });
    try {
      if (engine === "codex" && task.sessionId && (await provider.readStoredHistory(task, signal)))
        return;
      const snapshot = await provider.readTask(task.id, { signal });
      if (snapshot.writeAccess === "external" && snapshot.turns.length === 0)
        throw new Error("会话被其他客户端占用，历史尚未同步");
    } finally {
      signal.removeEventListener("abort", stop);
      try {
        await provider.close();
      } finally {
        await handle?.close();
      }
    }
  };
  try {
    await replay();
  } catch (error) {
    signal.throwIfAborted();
    if (engine !== "codex" || !task.sessionId) throw error;
    const previous = codexResumeProvider(error, task.sessionId);
    if (!previous) throw error;
    await replay(previous);
  }
}

interface Cursor {
  task: string;
  query: string;
  page: string;
  offset: number;
}
/** 只检索应用可见消息；分页固定在不可变投影上，不把思考、工具原始 JSON 或凭据当作正文。 */
export async function searchAcpHistory(
  history: AcpHistory,
  task: string,
  input: SearchOccurrencesQuery,
  {
    signal,
    limit = 30,
    loadHistory,
  }: {
    signal?: AgentCancellationSignal | undefined;
    limit?: 1 | 30 | undefined;
    loadHistory?: (() => Promise<void>) | undefined;
  } = {},
): Promise<SearchOccurrencesPage> {
  checkSearchCancellation(signal);
  const query = searchQuery(input.query);
  let state: Cursor;
  if (input.cursor !== undefined) {
    try {
      if (input.cursor.length > 8192) throw new Error();
      const parsed: unknown = JSON.parse(input.cursor);
      if (!parsed || typeof parsed !== "object") throw new Error();
      const value = parsed as Cursor;
      if (
        value.task !== task ||
        value.query !== query ||
        typeof value.page !== "string" ||
        !Number.isSafeInteger(value.offset) ||
        value.offset < 0
      )
        throw new Error();
      state = value;
    } catch {
      throw new Error("无效 ACP 搜索游标");
    }
  } else {
    let page = await history.currentCursor(task);
    // 同一历史指针同时判断冷缓存和固定搜索代际。只有重建后才需要重新读取。
    if (!page && loadHistory) {
      checkSearchCancellation(signal);
      await loadHistory();
      page = await history.currentCursor(task);
    }
    if (!page) return { data: [], nextCursor: null };
    state = { task, query, page, offset: 0 };
  }
  checkSearchCancellation(signal);
  for await (const page of history.pages(task, state.page)) {
    checkSearchCancellation(signal);
    const data: SearchOccurrencesPage["data"] = [];
    let offset = 0;
    for (const turn of page.turns)
      for (const item of turn.items) {
        if (item.type !== "message") continue;
        for (const match of searchTextMatches(item.text, query)) {
          if (offset++ < state.offset) continue;
          if (data.length === limit)
            return { data, nextCursor: JSON.stringify({ ...state, offset: offset - 1 }) };
          data.push({
            turnId: turn.id,
            itemId: item.id,
            turnCursor: state.page,
            ...searchTextSnippet(item.text, match.start, match.end),
          });
        }
      }
    if (data.length || !page.cursor)
      return {
        data,
        nextCursor: page.cursor
          ? JSON.stringify({ task, query, page: page.cursor, offset: 0 })
          : null,
      };
    state = { task, query, page: page.cursor, offset: 0 };
    checkSearchCancellation(signal);
  }
  return { data: [], nextCursor: null };
}
