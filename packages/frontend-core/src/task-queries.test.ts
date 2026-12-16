import { describe, expect, it, vi } from "vitest";
import {
  projectTasksInfiniteQueryOptions,
  taskQueueQueryKey,
  catalogQueryChanged,
  taskSnapshotQueryOptions,
} from "./task-queries.js";

describe("shared task queries", () => {
  it("passes cursor and cancellation to an injected page reader", async () => {
    const read = vi.fn().mockResolvedValue({ data: [], nextCursor: "next" });
    const options = projectTasksInfiniteQueryOptions<{ data: never[]; nextCursor: string | null }>(
      "p",
      read,
    );
    const signal = new AbortController().signal;
    await options.queryFn({ pageParam: "cursor", signal });
    expect(read).toHaveBeenCalledWith("cursor", signal);
    expect(
      options.getNextPageParam({ data: [], nextCursor: "cursor" }, [], "cursor"),
    ).toBeUndefined();
    expect(options.queryKey).toEqual(["projects", "p", "tasks"]);
  });

  it("keeps snapshot retention and queue keys stable", () => {
    const options = taskSnapshotQueryOptions("p", "t", vi.fn());
    expect(options.gcTime).toBe(30_000);
    expect(options.queryKey).toEqual(["projects", "p", "tasks", "t"]);
    expect(taskQueueQueryKey("p", "t")).toEqual(["projects", "p", "tasks", "t", "queue"]);
  });
});

it("跨端失效只刷新受影响的目录和队列，保留在途任务快照", () => {
  const change = {
    type: "catalog.changed" as const,
    projects: false,
    preferences: false,
    reset: false,
    tasks: ["p"],
    queues: [["p", "a"] as [string, string]],
  };
  expect(catalogQueryChanged(["projects", "p", "tasks", "pinned"], change)).toBe(true);
  expect(catalogQueryChanged(["projects", "p", "tasks", "a"], change)).toBe(false);
  expect(catalogQueryChanged(taskQueueQueryKey("p", "a"), change)).toBe(true);
  expect(catalogQueryChanged(taskQueueQueryKey("p", "b"), change)).toBe(false);
  expect(catalogQueryChanged(["projects", "other", "tasks"], change)).toBe(false);
  expect(catalogQueryChanged(["projects", "other", "tasks"], { ...change, reset: true })).toBe(
    true,
  );
});
