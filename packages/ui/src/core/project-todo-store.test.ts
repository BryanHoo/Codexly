import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { createProjectTodoStore } from "./project-todo-store.js";

describe("project todo server state", () => {
  const draft = { attachments: [], content: [{ type: "text" as const, text: "正式内容" }] };
  const todo = {
    id: "todo-1",
    projectId: "project-a",
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    draft,
  };
  function setup() {
    const queryClient = new QueryClient();
    const client = {
      getTaskAttachmentUrl: vi.fn(() => ""),
      getProjectAttachmentUrl: vi.fn(() => ""),
      createProjectTodo: vi.fn(() => Promise.resolve({ todo, todos: { data: [todo] } })),
      listProjectTodos: vi.fn(() => Promise.resolve({ data: [todo] })),
      saveProjectTodo: vi.fn(() =>
        Promise.resolve({
          todo: { ...todo, version: 2 },
          todos: { data: [{ ...todo, version: 2 }] },
        }),
      ),
      deleteProjectTodo: vi.fn(() => Promise.resolve({ deleted: true, todos: { data: [] } })),
    };
    return { client, queryClient, store: createProjectTodoStore({ client, queryClient }) };
  }
  it("merges a compact receipt without losing other records or applying a stale edit", async () => {
    const { client, queryClient } = setup();
    const key = ["projects", "project-a", "todos"];
    const other = { ...todo, id: "other" };
    queryClient.setQueryData(key, { data: [other] });
    const store = createProjectTodoStore({
      client: {
        ...client,
        createProjectTodo: () => Promise.resolve({ todo }),
        saveProjectTodo: () => {
          queryClient.setQueryData(key, { data: [{ ...todo, version: 3 }, other] });
          return Promise.resolve({ todo: { ...todo, version: 2 } });
        },
        deleteProjectTodo: () => Promise.resolve({ deleted: true }),
      },
      queryClient,
    });
    await store.create(todo.projectId, draft);
    expect(store.list(todo.projectId).map(({ id }) => id)).toEqual([other.id, todo.id]);
    await store.save(todo.projectId, todo.id, draft);
    expect(store.read(todo.projectId, todo.id)?.version).toBe(3);
    await store.remove(todo.projectId, todo.id);
    expect(store.list(todo.projectId).map(({ id }) => id)).toEqual([other.id]);
  });

  it("does not restore stale data from the receipt of a disconnected client", async () => {
    const { client, store, queryClient } = setup();
    client.createProjectTodo.mockRejectedValueOnce(new Error("disconnected"));
    await expect(store.create(todo.projectId, draft)).rejects.toThrow("disconnected");
    queryClient.setQueryData(store.queryOptions(todo.projectId).queryKey, {
      data: [{ ...todo, version: 2 }],
    });
    await store.create(todo.projectId, draft);
    expect(store.read(todo.projectId, todo.id)?.version).toBe(2);
  });

  it("keeps a low-frequency fallback without background polling", () => {
    const { store } = setup();
    expect(store.queryOptions("project-a").refetchInterval).toBe(60_000);
    expect(store.queryOptions("project-a").refetchIntervalInBackground).toBe(false);
  });
  it("ignores observer option changes but publishes query data changes", () => {
    const { store, queryClient } = setup();
    const options = store.queryOptions("project-a");
    const observer = new QueryObserver(queryClient, options);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    observer.setOptions({ ...options, staleTime: 100 });
    expect(listener).not.toHaveBeenCalled();
    queryClient.setQueryData(options.queryKey, { data: [todo] });
    expect(listener).toHaveBeenCalledOnce();
    expect(store.list("project-a")).toHaveLength(1);
    unsubscribe();
    observer.destroy();
  });
  it("stores only server-confirmed records and keeps working drafts local", async () => {
    const { store, client } = setup();
    await store.create("project-a", draft);
    store.updateWorking("project-a", "todo-1", {
      attachments: [],
      content: [{ type: "text", text: "未保存" }],
    });
    expect(store.read("project-a", "todo-1")?.draft).toEqual(draft);
    expect(store.readWorking("project-a", "todo-1")?.content[0]).toEqual({
      type: "text",
      text: "未保存",
    });
    expect(client.saveProjectTodo).not.toHaveBeenCalled();
    expect(store.list("other")).toEqual([]);
    await store.save("project-a", "todo-1", draft);
    expect(client.saveProjectTodo).toHaveBeenCalledWith(
      "project-a",
      "todo-1",
      { draft, expectedVersion: 1 },
      expect.any(Object),
    );
    expect(store.readWorking("project-a", "todo-1")).toBeUndefined();
  });
  it("releases rebuildable views only after the last consumer leaves", () => {
    const { store, queryClient } = setup();
    const key = store.queryOptions("project-a").queryKey;
    queryClient.setQueryData(key, { data: [todo] });
    queryClient.setQueryData(store.queryOptions("project-b").queryKey, {
      data: [{ ...todo, projectId: "project-b" }],
    });
    const first = store.subscribe(vi.fn());
    const last = store.subscribe(vi.fn());
    const original = store.list("project-a");
    const other = store.list("project-b");
    expect(store.list("project-a")).toBe(original);
    first();
    expect(store.list("project-a")).toBe(original);
    last();

    const unsubscribe = store.subscribe(vi.fn());
    const rebuilt = store.list("project-a");
    // 查询数据保持相同引用，仍须重建视图，防止读到新数据掩盖旧缓存未释放。
    expect(rebuilt).not.toBe(original);
    expect(rebuilt).toEqual(original);
    expect(store.list("project-a")).toBe(rebuilt);
    expect(store.list("project-b")).not.toBe(other);
    unsubscribe();
    queryClient.clear();
  });
  it("preserves working drafts across idle query removal and resumes updates", () => {
    const { store, queryClient } = setup();
    const key = store.queryOptions("project-a").queryKey;
    queryClient.setQueryData(key, { data: [todo] });
    const unsubscribe = store.subscribe(vi.fn());
    const working = { ...draft, content: [{ type: "text" as const, text: "未保存修改" }] };
    store.updateWorking("project-a", todo.id, working);
    store.list("project-a");
    unsubscribe();
    queryClient.removeQueries({ queryKey: key });
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(store.readWorking("project-a", todo.id)).toBe(working);

    const listener = vi.fn();
    const stop = store.subscribe(listener);
    expect(store.list("project-a")).toEqual([]);
    queryClient.setQueryData(key, { data: [{ ...todo, version: 2 }] });
    expect(listener).toHaveBeenCalledOnce();
    expect(store.read("project-a", todo.id)?.workingDraft).toBe(working);
    expect(store.read("project-a", todo.id)?.version).toBe(1);
    stop();
    queryClient.clear();
  });
  it("does not remove a todo or its draft when the server rejects deletion", async () => {
    const { store, client } = setup();
    await store.create("project-a", draft);
    client.deleteProjectTodo.mockRejectedValueOnce(new Error("conflict"));
    await expect(store.remove("project-a", "todo-1")).rejects.toThrow("conflict");
    expect(store.read("project-a", "todo-1")).toBeDefined();
  });
  it("restores an unpublished edit at its original version and keeps it until explicitly discarded", async () => {
    const { queryClient, client } = setup();
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
      removeItem: (key: string) => {
        memory.delete(key);
      },
    };
    const open = () => createProjectTodoStore({ queryClient, client, editorStorage: storage });
    const store = open();
    const key = store.queryOptions("project-a").queryKey;
    queryClient.setQueryData(key, { data: [todo] });
    const working = { ...draft, content: [{ type: "text" as const, text: "本机未发布修改" }] };
    store.updateWorking("project-a", todo.id, working);
    queryClient.setQueryData(key, { data: [{ ...todo, version: 2 }] });
    const restored = open();
    expect(restored.read("project-a", todo.id)).toMatchObject({
      version: 1,
      workingDraft: working,
    });
    client.saveProjectTodo.mockRejectedValueOnce(new Error("conflict"));
    await expect(restored.save("project-a", todo.id, working)).rejects.toThrow("conflict");
    expect(open().read("project-a", todo.id)?.workingDraft).toEqual(working);
    restored.discardWorking("project-a", todo.id);
    expect(open().read("project-a", todo.id)?.workingDraft).toBeUndefined();
  });
  it("keeps the opened version when another client saves before the first keystroke", async () => {
    const { store, queryClient, client } = setup();
    const key = store.queryOptions("project-a").queryKey;
    queryClient.setQueryData(key, { data: [todo] });
    const close = store.beginEditing("project-a", todo.id);
    queryClient.setQueryData(key, { data: [{ ...todo, version: 2 }] });
    store.updateWorking("project-a", todo.id, draft);
    client.saveProjectTodo.mockRejectedValueOnce(new Error("conflict"));
    await expect(store.save("project-a", todo.id, draft)).rejects.toThrow("conflict");
    expect(client.saveProjectTodo).toHaveBeenCalledWith(
      "project-a",
      todo.id,
      { draft, expectedVersion: 1 },
      expect.any(Object),
    );
    close?.();
    expect(store.readWorking("project-a", todo.id)).toBe(draft);
    store.discardWorking("project-a", todo.id);
    expect(store.read("project-a", todo.id)?.version).toBe(2);
  });
  it("keeps a newer peer snapshot when a delayed save receipt arrives", async () => {
    const { store, queryClient } = setup();
    const key = store.queryOptions("project-a").queryKey;
    queryClient.setQueryData(key, { data: [todo] });
    const pending = store.save("project-a", todo.id, draft);
    queryClient.setQueryData(key, { data: [{ ...todo, version: 3 }] });
    await pending;
    expect(store.read("project-a", todo.id)?.version).toBe(3);
  });
  it("shares Query cache updates without replacing a working draft", async () => {
    const { store, queryClient } = setup();
    await store.create("project-a", draft);
    const working = { ...draft, content: [{ type: "text" as const, text: "本地修改" }] };
    store.updateWorking("project-a", "todo-1", working);
    queryClient.setQueryData(["projects", "project-a", "todos"], {
      data: [{ ...todo, version: 2 }],
    });
    expect(store.read("project-a", "todo-1")?.version).toBe(1);
    expect(store.readWorking("project-a", "todo-1")).toEqual(working);
    // 工作副本保留编辑起点版本，保存时交给服务器检测冲突。
  });
});
