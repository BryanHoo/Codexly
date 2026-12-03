import type { TurnOutputRates } from "@codexly/frontend-core/turn-output-rate";
import { bindTaskRuntime } from "@codexly/frontend-core/task-runtime-binding";
import type { AgentTaskSnapshotResponse } from "@/protocol/index.js";
import { loadTaskHistory } from "@codexly/frontend-core/task-history-page";
import { type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { selectTaskRuntimeMetadata } from "./task-view-selectors.js";

import { taskSnapshotQueryOptions } from "../../projects/project-queries.js";
import type { ProjectRuntimeManager } from "./project-runtime.js";
import {
  createTaskStore,
  createTaskStoreRegistry,
  type ReconstructedTaskSnapshot,
  type TaskStore,
} from "./task-store.js";

const taskStoreRegistry = createTaskStoreRegistry({ maxRetainedStores: 20 });
const emptyTaskStore = createTaskStore({ projectId: "", taskId: "" });

export type TaskRuntimeView = Readonly<{
  writeAccess?: import("./task-store.js").TaskStoreState["writeAccess"];
  activeTurnId: string | undefined;
  connectionState: "closed" | "connected" | "connecting" | "reconnecting";
  error: Error | null;
  hasOlderHistory: boolean;
  isLoadingOlderHistory: boolean;
  isPending: boolean;
  itemStructureRevision: number;
  loadOlderHistory: () => Promise<void>;
  metadata: ReturnType<typeof selectTaskRuntimeMetadata>;
  olderHistoryError: Error | null;
  readSnapshot: () => ReconstructedTaskSnapshot | undefined;
  store: TaskStore | undefined;
}>;

export function useTaskRuntime(
  projectId: string,
  taskId: string | undefined,
  projectRuntime: ProjectRuntimeManager,
  RateSampler?: typeof TurnOutputRates,
): TaskRuntimeView {
  const queryClient = useQueryClient();
  const client = projectRuntime.client;
  const taskScope = `${projectId}\u0000${taskId ?? ""}`;
  const [taskQueryState, setTaskQueryState] = useState<
    Readonly<{ error: Error | null; isPending: boolean; scope: string }>
  >({ error: null, isPending: taskId !== undefined, scope: taskScope });
  const [store, setStore] = useState<TaskStore>();
  const [isLoadingOlderHistory, setIsLoadingOlderHistory] = useState(false);
  const [olderHistoryError, setOlderHistoryError] = useState<Error | null>(null);
  const olderHistoryRequestRef = useRef<object | null>(null);
  const subscribedStore = store ?? emptyTaskStore;
  const activeTurnId = useStore(subscribedStore, (state) =>
    state.turnIds.findLast((turnId) => state.turnsById[turnId]?.status === "running"),
  );
  const connectionState = useStore(subscribedStore, (state) => state.connectionState);
  const runtimeError = useStore(subscribedStore, (state) => state.error);
  const storedWriteAccess = useStore(subscribedStore, (state) => state.writeAccess);
  const snapshotWriteAccess = useStore(subscribedStore, (state) => state.snapshotMetadata?.writeAccess);
  const metadata = useStore(subscribedStore, useShallow(selectTaskRuntimeMetadata));
  const itemStructureRevision = useStore(subscribedStore, (state) => state.itemStructureRevision);
  const turnsNextCursor = useStore(subscribedStore, (state) => state.turnsNextCursor);

  useEffect(() => {
    olderHistoryRequestRef.current = null;
    setIsLoadingOlderHistory(false);
    setOlderHistoryError(null);
    return () => {
      // 同步撤销旧任务的续页权限，卸载或切换后不再消费迟到历史。
      olderHistoryRequestRef.current = null;
    };
  }, [projectId, taskId]);

  useEffect(() => {
    if (taskId === undefined) {
      setStore(undefined);
      return;
    }
    const acquiredStore = taskStoreRegistry.acquire(projectId, taskId);
    // 在订阅事件流前开始采样，保留视图挂载前到达的首批正文。
    if (RateSampler !== undefined) {
      acquiredStore.getState().turnOutputRates.current ??= new RateSampler();
    }
    setStore(acquiredStore);
    return () => {
      taskStoreRegistry.release(projectId, taskId);
    };
  }, [projectId, taskId, RateSampler]);

  useEffect(() => {
    if (store === undefined || taskId === undefined) {
      return;
    }
    const storeIdentity = store.getState();
    if (storeIdentity.projectId !== projectId || storeIdentity.taskId !== taskId) {
      return;
    }
    const queryKey = taskSnapshotQueryOptions(projectId, taskId, client).queryKey;
    setTaskQueryState({ error: null, isPending: true, scope: taskScope });
    return bindTaskRuntime({
      cachedResponse: consumeTaskSnapshotQuery(queryClient, queryKey),
      read: (signal) => client.readTask(projectId, taskId, { signal, summary: true }),
      resume: (recover) => {
        const detach = projectRuntime.resumeTaskStore(store, recover);
        if (detach === undefined && storeIdentity.snapshotMetadata !== null) {
          // 缓存缺口仍需快照校准，明确展示恢复中，避免沿用旧的已连接状态。
          storeIdentity.setConnectionState("reconnecting");
        }
        return detach;
      },
      attach: (response, recover) => projectRuntime.attachTaskStore(response, store, recover),
      reconcile: (response) => { projectRuntime.reconcileTaskSnapshot(response); },
      onSnapshot: (response) => {
        if (response.snapshot.workspacePath !== undefined) {
          queryClient.setQueryData(
            ["projects", projectId, "task-workspace-paths", taskId],
            response.snapshot.workspacePath,
          );
        }
        // Store 接管完整历史后清除并发预热留下的 Query Payload。
        queryClient.removeQueries({ exact: true, queryKey });
        setTaskQueryState({ error: null, isPending: false, scope: taskScope });
      },
      onError: (error) => {
        setTaskQueryState({
          error: error instanceof Error ? error : new Error(String(error)),
          isPending: false,
          scope: taskScope,
        });
      },
    });
  }, [client, projectId, projectRuntime, queryClient, store, taskId, taskScope]);

  const activeRuntime =
    store === undefined ? undefined : selectActiveTaskStore(store, projectId, taskId);
  const loadOlderHistory = useCallback(async () => {
    if (activeRuntime === undefined || taskId === undefined || turnsNextCursor === null) {
      return;
    }
    if (olderHistoryRequestRef.current !== null) {
      return;
    }
    const requestToken = {};
    olderHistoryRequestRef.current = requestToken;
    setIsLoadingOlderHistory(true);
    setOlderHistoryError(null);
    try {
      await loadTaskHistory({
        getState: activeRuntime.getState,
        isCurrent: () => olderHistoryRequestRef.current === requestToken,
        readPage: (cursor) => client.readTask(projectId, taskId, { cursor, summary: true }),
        // 成功页逐页前插，后续失败也保留已加载内容和最新游标。
        prependPage: (response) => {
          activeRuntime.getState().prependHistory(response);
        },
      });
    } catch (error) {
      if (olderHistoryRequestRef.current === requestToken) {
        setOlderHistoryError(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      if (olderHistoryRequestRef.current === requestToken) {
        olderHistoryRequestRef.current = null;
        setIsLoadingOlderHistory(false);
      }
    }
  }, [activeRuntime, client, projectId, taskId, turnsNextCursor]);
  const hasHydratedSnapshot = activeRuntime?.getState().snapshotMetadata !== null;
  const taskQueryError = taskQueryState.scope === taskScope ? taskQueryState.error : null;
  const taskQueryPending =
    taskId !== undefined && (taskQueryState.scope !== taskScope || taskQueryState.isPending);
  const writeAccess = taskQueryPending
    ? "checking"
    : storedWriteAccess === "writable"
      ? snapshotWriteAccess ?? storedWriteAccess
      : storedWriteAccess;
  const error =
    activeRuntime === undefined || !hasHydratedSnapshot
      ? taskQueryError
      : connectionState === "closed" || storedWriteAccess === "unavailable"
        ? runtimeError
        : null;
  const readSnapshot = useCallback(
    () => activeRuntime?.getState().reconstructSnapshot(),
    [activeRuntime],
  );
  const isRuntimePending = deriveTaskRuntimePending({
    error,
    hasActiveRuntime: activeRuntime !== undefined,
    hasHydratedSnapshot,
    snapshotPending: taskQueryPending,
  });

  return useMemo(
    () => ({
      writeAccess: activeRuntime === undefined ? "checking" : writeAccess,
      activeTurnId,
      connectionState: activeRuntime === undefined ? "connecting" : connectionState,
      error,
      hasOlderHistory: turnsNextCursor !== null,
      isLoadingOlderHistory,
      isPending: isRuntimePending,
      itemStructureRevision,
      loadOlderHistory,
      metadata,
      olderHistoryError,
      readSnapshot,
      store: activeRuntime,
    }),
    [
      writeAccess,
      activeRuntime,
      activeTurnId,
      connectionState,
      error,
      isLoadingOlderHistory,
      isRuntimePending,
      itemStructureRevision,
      loadOlderHistory,
      metadata,
      olderHistoryError,
      readSnapshot,
      turnsNextCursor,
    ],
  );
}

export function consumeTaskSnapshotQuery(
  queryClient: Pick<QueryClient, "getQueryData" | "removeQueries">,
  queryKey: QueryKey,
): AgentTaskSnapshotResponse | undefined {
  const response = queryClient.getQueryData<AgentTaskSnapshotResponse>(queryKey);
  if (response !== undefined) {
    queryClient.removeQueries({ exact: true, queryKey });
  }
  return response;
}

export function removeRetainedTaskRuntime(projectId: string, taskId: string): boolean {
  return taskStoreRegistry.remove(projectId, taskId);
}

export function selectActiveTaskStore(
  store: TaskStore | undefined,
  projectId: string,
  taskId: string | undefined,
): TaskStore | undefined {
  const state = store?.getState();
  return taskId !== undefined && state?.projectId === projectId && state.taskId === taskId
    ? store
    : undefined;
}

export function deriveTaskRuntimePending(
  input: Readonly<{
    error: Error | null;
    hasActiveRuntime: boolean;
    hasHydratedSnapshot: boolean;
    snapshotPending: boolean;
  }>,
): boolean {
  if (input.error !== null || input.hasHydratedSnapshot) {
    return false;
  }
  // 已水合 Store 立即承担展示，后台 Snapshot 仅负责静默校准最新状态。
  return input.snapshotPending || !input.hasActiveRuntime;
}
