import { beforeAll, beforeEach, expect, test } from "vitest";
import { createCodexlyServer } from "./app.js";
import { createProvider, createServerOptions } from "./app-all.test-support.js";
import { createWorkspace, openRepository } from "./sqlite-state-repository.test-support.js";

const { provider, isTaskArchived, listTasks, readTask } = createProvider();
let app: Awaited<ReturnType<typeof createCodexlyServer>>;

beforeAll(async () => {
  // 导航 GET 只读取任务。整个文件复用 Fastify，逐例清理查询记录并注入单次响应。
  app = await createCodexlyServer(createServerOptions(provider));
  // 每个归档分区准备 101 页；导航不能随归档量增加列表请求。
  listTasks.mockImplementation((input) => {
    const page = Number(input?.cursor ?? 0);
    return Promise.resolve({ data: [], nextCursor: page < 100 ? String(page + 1) : null });
  });
  return () => app.close();
});

beforeEach(() => {
  isTaskArchived.mockReset();
  readTask.mockReset();
  listTasks.mockClear();
});

test.each([false, true, undefined])(
  "queries archive state once by identity (%s) without scanning 202 archive pages",
  async (archived) => {
    isTaskArchived.mockResolvedValueOnce(archived);
    const response = await app.inject({
      method: "GET",
      url: "/v1/projects/codexly/tasks/task-1/navigation",
    });
    expect(response.statusCode).toBe(200);
    if (archived === false)
      expect(response.json()).toMatchObject({ task: { snapshot: { id: "task-1" } } });
    else expect(response.json()).toEqual({ task: null });
    expect(isTaskArchived).toHaveBeenCalledExactlyOnceWith("task-1");
    expect(listTasks).not.toHaveBeenCalled();
  },
);

test("returns null for a missing task without listing archives", async () => {
  const response = await app.inject({
    method: "GET",
    url: "/v1/projects/codexly/tasks/missing/navigation",
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ task: null });
  expect(listTasks).not.toHaveBeenCalled();
});

test("normalizes an unavailable historical provider task", async () => {
  readTask.mockRejectedValueOnce(new Error("no rollout found for thread task-1"));
  const response = await app.inject({
    method: "GET",
    url: "/v1/projects/codexly/tasks/task-1/navigation",
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ task: null });
  expect(listTasks).not.toHaveBeenCalled();
});

test("reads the current native session binding only for the owning task scope", async () => {
  const store = await openRepository(await createWorkspace());
  const server = await createCodexlyServer({
    ...createServerOptions(provider),
    localCatalogStore: store,
  });
  try {
    const taskId = "local-task";
    await store.catalog("task.put", {
      id: taskId,
      provider: "codex",
      projectId: null,
      cwd: "/workspace",
      sessionId: null,
      title: "历史任务",
      status: "idle",
      archived: false,
      pinned: false,
      updatedAt: 1,
    });
    const read = () => server.inject({ url: `/v1/temporary/tasks/${taskId}/session-id` });
    expect((await read()).json()).toEqual({ sessionId: null });
    await store.catalog("task.patch", { id: taskId, sessionId: "native-session" });
    expect((await read()).json()).toEqual({ sessionId: "native-session" });
    await store.catalog("acp.session.rebind", {
      id: taskId,
      expectedSessionId: "native-session",
      sessionId: "replacement",
    });
    expect((await read()).json()).toEqual({ sessionId: "replacement" });
    const otherScope = await server.inject({
      url: `/v1/projects/codexly/tasks/${taskId}/session-id`,
    });
    expect(otherScope.statusCode).toBe(404);
    expect(otherScope.json()).toMatchObject({ code: "TASK_NOT_FOUND" });
    expect(readTask).not.toHaveBeenCalled();
    expect(listTasks).not.toHaveBeenCalled();
  } finally {
    await server.close();
  }
});
