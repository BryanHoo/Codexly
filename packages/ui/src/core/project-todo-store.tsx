import type { ProjectTodo, ProjectTodoDraft, SaveProjectTodoRequest } from "@codexly/protocol";
import { serializePromptSkillContent } from "@codexly/frontend-core/prompt-content";
import {
  createComposerDraftStore,
  hostedDraft,
  createProjectTodoComposerScope as scope,
  type ComposerDraft,
  type DraftStorage,
} from "./composer-drafts.js";
import type { QueryClient } from "@tanstack/react-query";
import { v4 as createUuid } from "uuid";
export type { ComposerDraft } from "./composer-drafts.js";
export type ProjectTodoRecord = Omit<ProjectTodo, "draft"> &
  Readonly<{ draft: ComposerDraft; workingDraft?: ComposerDraft }>;
export interface TodoPage {
  data: ProjectTodo[];
}
interface TodoResponse {
  todo: ProjectTodo;
  todos?: TodoPage | undefined;
}
interface DeleteResponse {
  deleted: boolean;
  todos?: TodoPage | undefined;
}
interface TodoMutation {
  idempotencyKey: string;
}
export interface ProjectTodoClient {
  getTaskAttachmentUrl(projectId: string, taskId: string, id: string): string;
  getProjectAttachmentUrl(projectId: string, id: string): string;
  listProjectTodos(projectId: string, options: { signal: AbortSignal }): Promise<TodoPage>;
  createProjectTodo(
    projectId: string,
    draft: ProjectTodoDraft,
    options: TodoMutation,
  ): Promise<TodoResponse>;
  saveProjectTodo(
    projectId: string,
    todoId: string,
    input: SaveProjectTodoRequest,
    options: TodoMutation,
  ): Promise<TodoResponse>;
  deleteProjectTodo(
    projectId: string,
    todoId: string,
    version: number,
    options: TodoMutation,
  ): Promise<DeleteResponse>;
}
export const projectTodoQueryKey = (projectId: string) => ["projects", projectId, "todos"] as const;
export function projectTodoQueryOptions(
  projectId: string,
  client: ProjectTodoClient,
  prepareProject?: (id: string) => Promise<void>,
) {
  return {
    queryKey: projectTodoQueryKey(projectId),
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      await prepareProject?.(projectId);
      return client.listProjectTodos(projectId, { signal });
    },
    // 变更通知负责即时同步；低频轮询兜底旧服务或漏通知，后台页面不执行轮询。
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  };
}

function toPersistentDraft(draft: ComposerDraft): ProjectTodoDraft {
  return {
    content: [...draft.content],
    attachments: draft.attachments.map((item) => {
      if (item.source !== "host")
        throw new Error("Upload attachments before saving a project todo");
      return {
        id: item.id,
        kind: item.kind,
        mediaType: item.mediaType,
        name: item.name,
        size: item.size,
      };
    }),
  };
}

function toRecord(todo: ProjectTodo, client: ProjectTodoClient): ProjectTodoRecord {
  return { ...todo, draft: hostedDraft(todo.projectId, todo.draft, client) };
}

export function createProjectTodoStore({
  client,
  queryClient,
  prepareProject,
  editorStorage,
  onError,
}: {
  onError?: (error: unknown) => void;
  editorStorage?: DraftStorage;
  client: ProjectTodoClient;
  queryClient: QueryClient;
  prepareProject?: (id: string) => Promise<void>;
}) {
  const working = new Map<string, ProjectTodoRecord>();
  const views = new Map<
    string,
    { data: readonly ProjectTodo[]; revision: number; records: readonly ProjectTodoRecord[] }
  >();
  const listeners = new Set<() => void>();
  const attempts = new Map<string, { fingerprint: string; key: string }>();
  const empty: readonly ProjectTodo[] = [];
  let revision = 0;
  let workingRevision = 0;
  let unsubscribe: (() => void) | undefined;
  const composerDrafts = createComposerDraftStore(editorStorage, onError, client);
  const notify = () => {
    revision++;
    for (const listener of listeners) listener();
  };
  const changedDraft = () => {
    workingRevision++;
    notify();
  };
  const list = (projectId: string): readonly ProjectTodoRecord[] => {
    const data = queryClient.getQueryData<TodoPage>(projectTodoQueryKey(projectId))?.data ?? empty;
    const cached = views.get(projectId);
    if (cached?.data === data && cached.revision === workingRevision) return cached.records;
    const records = data.map((todo) => {
      const key = scope(projectId, todo.id);
      const current = working.get(key);
      if (current) return current;
      const record = toRecord(todo, client);
      const entry = composerDrafts.load(key);
      if (!entry?.version) return record;
      // 重新打开时仍按上次实际编辑的版本保存，离线期间的远端修改由后台比较版本。
      const restored = { ...record, version: entry.version, workingDraft: entry.draft };
      working.set(key, restored);
      return restored;
    });
    views.set(projectId, { data, revision: workingRevision, records });
    return records;
  };
  const read = (projectId: string, todoId: string) =>
    working.get(scope(projectId, todoId)) ?? list(projectId).find((todo) => todo.id === todoId);
  const mutate = async <T extends TodoResponse | DeleteResponse>(
    projectId: string,
    id: string,
    payload: unknown,
    action: (key: string) => Promise<T>,
    deletedId?: string,
  ) => {
    const queryKey = projectTodoQueryKey(projectId);
    const before = queryClient.getQueryData<TodoPage>(queryKey);
    const fingerprint = JSON.stringify(payload);
    const pending = attempts.get(id);
    const retry = pending?.fingerprint === fingerprint;
    const attempt = retry ? pending : { fingerprint, key: createUuid() };
    if (!retry) attempts.set(id, attempt);
    const result = await action(attempt.key);
    if (attempts.get(id) === attempt) attempts.delete(id);
    // 重试可能拿到很早以前的成功回执。与写入期间收到其他端刷新的情况一样，改读最新状态。
    if (!retry && queryClient.getQueryData(queryKey) === before) {
      if (result.todos) {
        queryClient.setQueryData(queryKey, result.todos);
      } else {
        const todo = "todo" in result ? result.todo : undefined;
        const data = (before?.data ?? []).filter((item) => item.id !== (todo?.id ?? deletedId));
        if (todo) {
          // 与 SQLite 的 updated_at DESC, id 一致，未变化的记录保持引用。
          const index = data.findIndex(
            (item) =>
              item.updatedAt < todo.updatedAt ||
              (item.updatedAt === todo.updatedAt && item.id > todo.id),
          );
          data.splice(index < 0 ? data.length : index, 0, todo);
        }
        queryClient.setQueryData(queryKey, { data });
      }
      if (!queryClient.isFetching({ queryKey })) return result;
    }
    await queryClient.invalidateQueries({ queryKey });
    return result;
  };
  const discardWorking = (projectId: string, todoId: string) => {
    const id = scope(projectId, todoId);
    composerDrafts.clear(id);
    if (working.delete(id)) changedDraft();
  };
  return {
    composerDrafts,
    client,
    onError,
    queryOptions: (projectId: string) => projectTodoQueryOptions(projectId, client, prepareProject),
    getRevision: () => revision,
    list,
    read,
    readWorking: (projectId: string, todoId: string) =>
      working.get(scope(projectId, todoId))?.workingDraft,
    beginEditing(projectId: string, todoId: string) {
      const id = scope(projectId, todoId);
      const record = read(projectId, todoId);
      if (!record || working.has(id)) return;
      // 编辑器打开后保持用户实际看到的版本，第一次键入前收到的远端更新也不能改变保存前提。
      working.set(id, record);
      return () => {
        if (working.get(id) === record) {
          working.delete(id);
          changedDraft();
        }
      };
    },
    async create(projectId: string, draft: ComposerDraft) {
      const persisted = toPersistentDraft(draft);
      const { todo } = await mutate(projectId, `create:${projectId}`, persisted, (key) =>
        client.createProjectTodo(projectId, persisted, { idempotencyKey: key }),
      );
      return toRecord(todo, client);
    },
    async save(projectId: string, todoId: string, draft: ComposerDraft) {
      const existing = read(projectId, todoId);
      if (existing === undefined) throw new Error("Project todo is unavailable");
      const input = { draft: toPersistentDraft(draft), expectedVersion: existing.version };
      const { todo } = await mutate(projectId, `save:${scope(projectId, todoId)}`, input, (key) =>
        client.saveProjectTodo(projectId, todoId, input, { idempotencyKey: key }),
      );
      discardWorking(projectId, todoId);
      return toRecord(todo, client);
    },
    async remove(projectId: string, todoId: string) {
      const existing = read(projectId, todoId);
      if (existing === undefined) return;
      await mutate(
        projectId,
        `delete:${scope(projectId, todoId)}`,
        existing.version,
        (key) =>
          client.deleteProjectTodo(projectId, todoId, existing.version, { idempotencyKey: key }),
        todoId,
      );
      discardWorking(projectId, todoId);
    },
    discardWorking,
    updateWorking(projectId: string, todoId: string, draft: ComposerDraft) {
      const existing = read(projectId, todoId);
      if (existing === undefined) return undefined;
      composerDrafts.put(scope(projectId, todoId), draft, existing.version);
      // 编辑副本固定原始版本；远端刷新不能偷偷推进版本并覆盖其他设备的修改。
      const record = { ...existing, workingDraft: draft };
      working.set(scope(projectId, todoId), record);
      changedDraft();
      return record;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      unsubscribe ??= queryClient.getQueryCache().subscribe((event) => {
        // 观察器每次渲染都会更新选项，不能因此推进外部 Store 版本并触发下一次渲染。
        if (event.type !== "updated" && event.type !== "removed") return;
        const key = event.query.queryKey as readonly unknown[];
        if (key[2] !== "todos") return;
        if (event.type === "removed") views.delete(String(key[1]));
        notify();
      });
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribe?.();
          unsubscribe = undefined;
          // 退订后无法接收查询回收的 removed 事件，立即释放可重建视图，避免继续持有待办数组。
          // 本地编辑副本独立保存在 working 中，恢复订阅后仍可叠加到最新查询数据上。
          views.clear();
        }
      };
    },
  };
}
export type ProjectTodoStore = ReturnType<typeof createProjectTodoStore>;

export function getProjectTodoSummary(todo: ProjectTodoRecord, attachmentFallback: string): string {
  return serializePromptSkillContent(todo.draft.content).trim() || attachmentFallback;
}
