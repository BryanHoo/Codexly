import { codexlyClient } from "./project-query-contracts.js";
import { describe, expect, it, vi } from "vitest";

import {
  archivedProjectTasksQueryOptions,
  completedTasksInfiniteQueryOptions,
} from "@codexly/workbench/project-task-query-options";

describe("archivedProjectTasksQueryOptions", () => {
  it("always refetches archived tasks when the dialog mounts", () => {
    const queryOptions = archivedProjectTasksQueryOptions("codexly", undefined, "", codexlyClient);

    expect(queryOptions.refetchOnMount).toBe("always");
  });
});

describe("completedTasksInfiniteQueryOptions", () => {
  it("100 个项目加临时任务分批读取，翻页跳过已耗尽的作用域", async () => {
    const ids = ["temporary", ...Array.from({ length: 100 }, (_, i) => "p" + String(i))];
    const queryCompletedTasks = vi
      .fn()
      .mockResolvedValueOnce({ data: [{ id: "a" }], nextCursor: { temporary: "older" } })
      .mockResolvedValueOnce({ data: [{ id: "b" }], nextCursor: null })
      .mockResolvedValueOnce({ data: [{ id: "c" }], nextCursor: null });
    const options = completedTasksInfiniteQueryOptions(ids, { queryCompletedTasks });
    const signal = new AbortController().signal;
    const first = await options.queryFn?.({ signal } as never);
    expect(first?.data.map((task) => task.id)).toEqual(["a", "b"]);
    expect(queryCompletedTasks.mock.calls.slice(0, 2)).toEqual([
      [{ projectIds: ids.slice(0, 100) }, { signal }],
      [{ projectIds: ["p99"] }, { signal }],
    ]);
    const last = await options.queryFn?.({ signal, pageParam: first?.nextCursor } as never);
    expect(queryCompletedTasks).toHaveBeenLastCalledWith(
      { projectIds: ["temporary"], cursor: { temporary: "older" } },
      { signal },
    );
    expect(last).toEqual({ data: [{ id: "c" }], nextCursor: null });
  });

  it("每页只发送一次聚合查询并原样传递游标和取消信号", async () => {
    const cursor = { "project-a": "next-a", "project-b": null };
    const client = {
      queryCompletedTasks: vi.fn().mockResolvedValue({ data: [], nextCursor: null }),
    };
    const options = completedTasksInfiniteQueryOptions(["project-a", "project-b"], client);

    const signal = new AbortController().signal;
    const page = await options.queryFn?.({ pageParam: cursor, signal } as never);
    expect(client.queryCompletedTasks).toHaveBeenCalledExactlyOnceWith(
      { projectIds: ["project-a", "project-b"], cursor },
      { signal },
    );
    expect(page).toEqual({ data: [], nextCursor: null });
  });
});
