import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  createContext,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import {
  createProjectTodoStore,
  type ProjectTodoRecord,
  type ProjectTodoStore,
} from "./project-todo-store.js";

export type ProjectTodoItem = Readonly<{ projectId: string; record: ProjectTodoRecord }>;
export const ProjectTodoContext = createContext<ProjectTodoStore | undefined>(undefined);

export function createProjectTodoProvider<Client>(
  useClient: () => Client,
  settings: (client: Client) => Omit<Parameters<typeof createProjectTodoStore>[0], "queryClient">,
) {
  return function ProjectTodoProvider({ children }: Readonly<{ children: ReactNode }>) {
    const queryClient = useQueryClient();
    const client = useClient();
    const [store] = useState(() => createProjectTodoStore({ ...settings(client), queryClient }));
    useEffect(
      () => () => {
        store.composerDrafts.dispose();
      },
      [store],
    );
    return <ProjectTodoContext.Provider value={store}>{children}</ProjectTodoContext.Provider>;
  };
}

export function useProjectTodoStore(): ProjectTodoStore {
  const store = useContext(ProjectTodoContext);
  if (store === undefined)
    throw new Error("useProjectTodoStore must be used inside ProjectTodoProvider");
  return store;
}

export function useProjectTodos(projectId: string) {
  const store = useProjectTodoStore();
  const getSnapshot = useCallback(() => store.list(projectId), [projectId, store]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useProjectTodoQuery(projectId: string) {
  const store = useProjectTodoStore();
  const query = useQuery({
    ...store.queryOptions(projectId),
    enabled: projectId !== TEMPORARY_TASK_SCOPE_ID,
  });
  useEffect(() => {
    if (query.error !== null) store.onError?.(query.error);
  }, [store, query.error]);
  return query;
}

export function useAllProjectTodos(projectIds: readonly string[]): readonly ProjectTodoItem[] {
  const store = useProjectTodoStore();
  const queries = useQueries({
    queries: projectIds.map((id) => store.queryOptions(id)),
  });
  const error = queries.find((query) => query.error !== null)?.error;
  useEffect(() => {
    if (error !== undefined) store.onError?.(error);
  }, [store, error]);
  const revision = useSyncExternalStore(store.subscribe, store.getRevision, store.getRevision);
  // 稳定聚合结果的引用，避免看板更新其他服务器时重新发布没有变化的待办。
  return useMemo(
    () =>
      projectIds.flatMap((projectId) =>
        store.list(projectId).map((record) => ({ projectId, record })),
      ),
    [store, projectIds, revision],
  );
}

export function useProjectTodoEditing(projectId: string, initialTodoId?: string) {
  const projectTodos = useProjectTodoStore();
  const query = useProjectTodoQuery(projectId);
  const todos = useProjectTodos(projectId);
  const [editingTodo, setEditingTodo] = useState<
    Readonly<{ projectId: string; todoId: string }> | undefined
  >(
    initialTodoId !== undefined && projectTodos.read(projectId, initialTodoId) !== undefined
      ? { projectId, todoId: initialTodoId }
      : undefined,
  );
  const editingTodoId = editingTodo?.projectId === projectId ? editingTodo.todoId : undefined;

  useEffect(() => {
    setEditingTodo(
      initialTodoId !== undefined && projectTodos.read(projectId, initialTodoId) !== undefined
        ? { projectId, todoId: initialTodoId }
        : undefined,
    );
  }, [initialTodoId, projectId, projectTodos, query.isSuccess]);

  useLayoutEffect(() => {
    if (editingTodoId !== undefined) return projectTodos.beginEditing(projectId, editingTodoId);
  }, [projectId, editingTodoId, projectTodos]);

  const complete = () => {
    setEditingTodo(undefined);
  };
  const remove = async (todoId: string) => {
    try {
      await projectTodos.remove(projectId, todoId);
      if (editingTodoId === todoId) complete();
    } catch (error) {
      projectTodos.onError?.(error);
    }
  };
  const restore = (todoId: string, clearCurrent: () => void) => {
    if (projectTodos.read(projectId, todoId) === undefined) return;
    if (editingTodoId === undefined) clearCurrent();
    setEditingTodo({ projectId, todoId });
  };
  return {
    complete,
    editingTodoId,
    projectTodos,
    remove,
    restore,
    todos,
    query,
  } as const;
}

export function ProjectTodoComposerGate({
  t,
  active,
  query,
  children,
}: Readonly<{
  t: (key: string) => string;
  active: boolean;
  query: ReturnType<typeof useProjectTodoEditing>["query"];
  children: ReactNode;
}>) {
  // 编辑持久化待办前等待正文恢复，避免用空草稿覆盖服务端数据。
  if (!active || query.isSuccess) return children;
  return (
    <div role="status" className="p-4 text-sm text-muted-foreground">
      {query.error?.message ?? t("taskBoard.loading")}
      {query.isError && (
        <button type="button" onClick={() => void query.refetch()}>
          {t("composer.retryTodoLoad")}
        </button>
      )}
    </div>
  );
}
