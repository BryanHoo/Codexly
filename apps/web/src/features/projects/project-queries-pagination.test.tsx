import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  cacheRemovedProjectTask,
  taskPinMutationOptions,
  taskRenameMutationOptions,
  taskArchiveMutationOptions,
  cacheUnarchivedProjectTask,
  type CodexlyReadClient,
  listProjectTasksForSearch,
  listPinnedProjectTasks,
  projectTasksInfiniteQueryOptions,
  removeArchivedProjectTaskAndRefill,
  flattenProjectTaskPages,
} from "./project-queries.js";
import { project, task, snapshotResponse } from "./project-queries.test-support.js";

describe("project pagination queries", () => {
  it("loads only the first task page until the next page is explicitly requested", async () => {
    const nextTask = { ...task, id: "task-2", title: "后续分页任务" };
    const listTasks = vi
      .fn<CodexlyReadClient["listTasks"]>()
      .mockResolvedValueOnce({ data: [task], nextCursor: "next-page" })
      .mockResolvedValueOnce({ data: [nextTask], nextCursor: null });
    const client = {
      listProjects: vi.fn(() => Promise.resolve({ data: [project], nextCursor: null })),
      listTasks,
      readTask: vi.fn(() => Promise.resolve(snapshotResponse)),
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const queryOptions = projectTasksInfiniteQueryOptions("codexly", client);
    const queryObserver = new InfiniteQueryObserver(queryClient, queryOptions);
    const unsubscribe = queryObserver.subscribe(() => undefined);

    await expect(queryObserver.refetch()).resolves.toMatchObject({
      data: {
        pageParams: [undefined],
        pages: [{ data: [task], nextCursor: "next-page" }],
      },
    });
    expect(queryClient.getQueryData(queryOptions.queryKey)).toEqual({
      pageParams: [undefined],
      pages: [{ data: [task], nextCursor: "next-page" }],
    });
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(listTasks.mock.calls[0]?.slice(0, 2)).toEqual(["codexly", { limit: 5 }]);
    expect(listTasks.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);

    await expect(queryObserver.fetchNextPage()).resolves.toMatchObject({
      data: {
        pageParams: [undefined, "next-page"],
        pages: [
          { data: [task], nextCursor: "next-page" },
          { data: [nextTask], nextCursor: null },
        ],
      },
    });
    expect(listTasks.mock.calls[1]?.slice(0, 2)).toEqual([
      "codexly",
      {
        cursor: "next-page",
        limit: 5,
      },
    ]);
    expect(listTasks.mock.calls[1]?.[2]?.signal).toBeInstanceOf(AbortSignal);
    unsubscribe();
  });

  it("reads the search catalog once and forwards the query signal", async () => {
    const secondTask = { ...task, id: "task-2", title: "完整搜索结果" };
    const listTaskCatalog = vi.fn().mockResolvedValueOnce({ data: [task, secondTask] });
    const signal = new AbortController().signal;

    await expect(
      listProjectTasksForSearch("codexly", { listTaskCatalog }, signal),
    ).resolves.toEqual([task, secondTask]);
    expect(listTaskCatalog).toHaveBeenCalledExactlyOnceWith("codexly", {}, { signal });
  });

  it("reads the pinned catalog once", async () => {
    const secondTask = { ...task, id: "task-2", pinned: true, title: "较早固定任务" };
    const listTaskCatalog = vi
      .fn()
      .mockResolvedValueOnce({ data: [{ ...task, pinned: true }, secondTask] });

    await expect(listPinnedProjectTasks("codexly", { listTaskCatalog })).resolves.toEqual([
      { ...task, pinned: true },
      secondTask,
    ]);
    expect(listTaskCatalog).toHaveBeenCalledExactlyOnceWith("codexly", { pinned: true });
  });

  it("refetches the active first page after archive to keep five recent tasks visible", async () => {
    const initialTasks = Array.from({ length: 5 }, (_, index) => ({
      ...task,
      id: `task-${String(index + 1)}`,
      title: `Task ${String(index + 1)}`,
    }));
    const replenishedTasks = [...initialTasks.slice(1), { ...task, id: "task-6", title: "Task 6" }];
    const listTasks = vi
      .fn()
      .mockResolvedValueOnce({ data: initialTasks, nextCursor: "next-page" })
      .mockResolvedValueOnce({ data: replenishedTasks, nextCursor: null });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryOptions = projectTasksInfiniteQueryOptions("codexly", {
      listProjects: vi.fn(),
      listTasks,
      readTask: vi.fn(),
    });
    const queryObserver = new InfiniteQueryObserver(queryClient, queryOptions);
    const unsubscribe = queryObserver.subscribe(() => undefined);
    await queryObserver.refetch();
    queryClient.setQueryData(["projects", "codexly", "tasks", "search-source"], initialTasks);

    await removeArchivedProjectTaskAndRefill(queryClient, "codexly", "task-1");

    expect(flattenProjectTaskPages(queryClient.getQueryData(queryOptions.queryKey))).toEqual(
      replenishedTasks,
    );
    expect(queryClient.getQueryData(["projects", "codexly", "tasks", "search-source"])).toEqual(
      initialTasks.slice(1),
    );
    expect(listTasks).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("caches the server-refilled page after archive without another read", () => {
    const queryClient = new QueryClient();
    const nextTask = { ...task, id: "task-2", title: "补位任务" };
    queryClient.setQueryData(["projects", "codexly", "tasks", "pinned"], [task, nextTask]);
    queryClient.setQueryData(["projects", "codexly", "tasks", "search-source"], [task, nextTask]);

    cacheRemovedProjectTask(queryClient, "codexly", task.id, {
      data: [nextTask],
      nextCursor: null,
    });

    expect(
      flattenProjectTaskPages(queryClient.getQueryData(["projects", "codexly", "tasks"])),
    ).toEqual([nextTask]);
    expect(queryClient.getQueryData(["projects", "codexly", "tasks", "pinned"])).toEqual([
      nextTask,
    ]);
    expect(queryClient.getQueryData(["projects", "codexly", "tasks", "search-source"])).toEqual([
      nextTask,
    ]);
  });

  it("归档回执刷新首屏，归档前发出的旧请求不能复活已移除任务", async () => {
    const queryClient = new QueryClient();
    const key = ["projects", task.projectId, "tasks"];
    const pinned = [...key, "pinned"];
    const old = { pages: [{ data: [task], nextCursor: null }], pageParams: [undefined] };
    queryClient.setQueryData(key, old);
    queryClient.setQueryData(pinned, [task]);
    const stale = Promise.withResolvers<undefined>();
    const filtered = [...key, "sidebar-filtered", "codex"];
    const reads = Promise.allSettled([
      queryClient.fetchQuery({
        queryKey: filtered,
        queryFn: async () => {
          await stale.promise;
          return old;
        },
      }),
      queryClient.fetchQuery({
        queryKey: key,
        queryFn: async () => {
          await stale.promise;
          return old;
        },
      }),
      queryClient.fetchQuery({
        queryKey: pinned,
        queryFn: async () => {
          await stale.promise;
          return [task];
        },
      }),
    ]);
    const next = { ...task, id: "next" };
    await queryClient
      .getMutationCache()
      .build(
        queryClient,
        taskArchiveMutationOptions({
          archiveTask: () =>
            Promise.resolve({
              status: "archived",
              taskId: task.id,
              tasks: { data: [next], nextCursor: null },
            }),
        }),
      )
      .execute({ projectId: task.projectId, taskId: task.id });
    stale.resolve(undefined);
    await reads;
    expect(flattenProjectTaskPages(queryClient.getQueryData(key))).toEqual([next]);
    expect(queryClient.getQueryData(pinned)).toEqual([]);
    expect(queryClient.getQueryData(filtered)).toBeUndefined();
  });

  it("caches the server-sorted active page after unarchive", () => {
    const queryClient = new QueryClient();
    const restoredTask = { ...task, id: "restored-task", title: "恢复任务" };
    queryClient.setQueryData(["projects", "codexly", "tasks", "pinned"], [task]);
    queryClient.setQueryData(["projects", "codexly", "tasks", "search-source"], [task]);

    cacheUnarchivedProjectTask(queryClient, "codexly", {
      data: [restoredTask, task],
      nextCursor: null,
    });

    expect(
      flattenProjectTaskPages(queryClient.getQueryData(["projects", "codexly", "tasks"])),
    ).toEqual([restoredTask, task]);
    expect(queryClient.getQueryData(["projects", "codexly", "tasks", "pinned"])).toBeUndefined();
    expect(
      queryClient.getQueryData(["projects", "codexly", "tasks", "search-source"]),
    ).toBeUndefined();
  });

  it("caches the server-sorted pinned catalog after pinning", async () => {
    const queryClient = new QueryClient();
    const pinnedTask = { ...task, pinned: true };
    const olderPinnedTask = { ...task, id: "older-task", pinned: true };
    queryClient.setQueryData(["projects", "codexly", "tasks", "pinned"], [olderPinnedTask]);

    await queryClient
      .getMutationCache()
      .build(
        queryClient,
        taskPinMutationOptions({
          pinTask: () =>
            Promise.resolve({
              task: pinnedTask,
              pinnedTasks: { data: [pinnedTask, olderPinnedTask] },
            }),
        }),
      )
      .execute({ projectId: task.projectId, taskId: task.id, pinned: true });

    // 时间线可以先于首屏加载。单条置顶回执不能变成截断了项目历史的首屏。
    expect(queryClient.getQueryData(["projects", "codexly", "tasks"])).toBeUndefined();
    expect(queryClient.getQueryData(["projects", "codexly", "tasks", "pinned"])).toEqual([
      pinnedTask,
      olderPinnedTask,
    ]);
  });

  it("caches the server task catalog after renaming", async () => {
    const queryClient = new QueryClient();
    const renamedTask = { ...task, title: "服务端标题" };
    const catalogTask = { ...task, id: "catalog-task", title: "目录任务" };
    queryClient.setQueryData(["projects", "codexly", "tasks", "search-source"], [task]);

    const key = ["projects", task.projectId, "tasks"];
    const old = { pages: [{ data: [task], nextCursor: null }], pageParams: [undefined] };
    queryClient.setQueryData(key, old);
    const stale = Promise.withResolvers<typeof old>();
    const read = queryClient
      .fetchQuery({ queryKey: key, queryFn: () => stale.promise })
      .catch(() => undefined);
    await queryClient
      .getMutationCache()
      .build(
        queryClient,
        taskRenameMutationOptions({
          renameTask: () =>
            Promise.resolve({
              task: renamedTask,
              taskCatalog: { data: [catalogTask, renamedTask] },
            }),
        }),
      )
      .execute({
        projectId: task.projectId,
        taskId: task.id,
        title: renamedTask.title,
        expectedTitle: task.title,
      });
    stale.resolve(old);
    await read;
    expect(flattenProjectTaskPages(queryClient.getQueryData(key))).toEqual([renamedTask]);

    expect(queryClient.getQueryData(["projects", "codexly", "tasks", "search-source"])).toEqual([
      catalogTask,
      renamedTask,
    ]);
  });
});
