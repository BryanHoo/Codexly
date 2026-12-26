import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installInactiveSnapshotMemoryLimit } from "@codexly/frontend-core/snapshot-memory";

// Web 和桌面安装同一个缓存限制器，在此用真实 QueryClient 验证快照淘汰与观察者生命周期。
describe("installInactiveSnapshotMemoryLimit", () => {
  let queryClient: QueryClient;
  let uninstall: () => void;

  beforeEach(() => {
    // 使用真实任务快照的 30 秒 GC，验证预算清理无需等待定时回收。
    queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 30_000 } } });
    uninstall = vi.fn();
  });

  afterEach(() => {
    uninstall();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    [2, 6],
    [undefined, 12],
    [4, 12],
    [8, 18],
  ] as const)("sizes the inactive cache for a client reporting %s GiB", (deviceMemory, count) => {
    vi.stubGlobal("navigator", { deviceMemory });
    uninstall = installInactiveSnapshotMemoryLimit(queryClient);
    for (let i = 0; i < 20; i++) {
      queryClient.setQueryData(["projects", "p", "tasks", String(i)], { text: "短消息" });
    }
    expect(queryClient.getQueryCache().getAll()).toHaveLength(count);
    expect(queryClient.getQueryData(["projects", "p", "tasks", "19"])).toBeDefined();
  });

  it("evicts least-recently-updated inactive task snapshots by bytes", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 700, 10);
    const firstKey = ["projects", "project-1", "tasks", "task-1"] as const;
    const secondKey = ["projects", "project-1", "tasks", "task-2"] as const;

    queryClient.setQueryData(firstKey, { snapshot: { text: "一".repeat(100) } });
    queryClient.setQueryData(secondKey, { snapshot: { text: "二".repeat(100) } });

    expect(queryClient.getQueryData(firstKey)).toBeUndefined();
    expect(queryClient.getQueryData(secondKey)).toBeDefined();
  });

  it("immediately removes all oversized inactive snapshots from the query cache", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 1024, 12);

    // 三份正文各占 2 KiB，不能因 LRU 拒收而在 1 KiB 预算外保留 6 KiB。
    for (let index = 0; index < 3; index += 1) {
      const queryKey = ["projects", "project-1", "tasks", `task-${String(index)}`] as const;
      queryClient.setQueryData(queryKey, { text: "x".repeat(2048) });

      expect(queryClient.getQueryCache().find({ exact: true, queryKey })).toBeUndefined();
    }
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it("removes a cached snapshot when an update makes it oversized", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 1024, 12);
    const firstKey = ["projects", "project-1", "tasks", "task-1"] as const;
    const updatedKey = ["projects", "project-1", "tasks", "task-2"] as const;
    const nextKey = ["projects", "project-1", "tasks", "task-3"] as const;
    const smallSnapshot = { text: "x".repeat(200) };

    queryClient.setQueryData(firstKey, smallSnapshot);
    queryClient.setQueryData(updatedKey, smallSnapshot);
    queryClient.setQueryData(updatedKey, { text: "x".repeat(2048) });

    expect(queryClient.getQueryCache().find({ exact: true, queryKey: updatedKey })).toBeUndefined();
    expect(queryClient.getQueryData(firstKey)).toEqual(smallSnapshot);

    queryClient.setQueryData(nextKey, smallSnapshot);
    expect(queryClient.getQueryData(firstKey)).toEqual(smallSnapshot);
    expect(queryClient.getQueryData(nextKey)).toEqual(smallSnapshot);
  });

  it("does not scan later turns after an inactive snapshot exceeds its byte budget", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 1024, 12);
    const queryKey = ["projects", "project-1", "tasks", "large"] as const;
    const readTail = vi.fn(() => "unused");
    const tail = {
      get text() {
        return readTail();
      },
    };
    queryClient.setQueryData(queryKey, { turns: [{ text: "你".repeat(512) }, tail] });
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    expect(readTail).not.toHaveBeenCalled();
  });

  it("retains an oversized observed snapshot until its last observer unsubscribes", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 1024, 12);
    const queryKey = ["projects", "project-1", "tasks", "task-1"] as const;
    const snapshot = { text: "x".repeat(2048) };
    const firstObserver = new QueryObserver(queryClient, { queryKey, enabled: false });
    const secondObserver = new QueryObserver(queryClient, { queryKey, enabled: false });
    const unsubscribeFirst = firstObserver.subscribe(vi.fn());
    const unsubscribeSecond = secondObserver.subscribe(vi.fn());

    try {
      queryClient.setQueryData(queryKey, snapshot);
      expect(queryClient.getQueryData(queryKey)).toEqual(snapshot);

      unsubscribeFirst();
      expect(queryClient.getQueryData(queryKey)).toEqual(snapshot);

      unsubscribeSecond();
      expect(queryClient.getQueryCache().find({ exact: true, queryKey })).toBeUndefined();
    } finally {
      unsubscribeFirst();
      unsubscribeSecond();
    }
  });

  it.each([
    { maxBytes: 0, maxEntries: 12 },
    { maxBytes: 1024, maxEntries: 0 },
  ])("removes inactive snapshots with limits $maxBytes bytes / $maxEntries entries", (limits) => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, limits.maxBytes, limits.maxEntries);
    const queryKey = ["projects", "project-1", "tasks", "task-1"] as const;

    queryClient.setQueryData(queryKey, { text: "正文" });

    expect(queryClient.getQueryCache().find({ exact: true, queryKey })).toBeUndefined();
  });

  it("does not apply the snapshot budget to unrelated queries", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 0, 0);

    queryClient.setQueryData(["projects"], { text: "保留" });

    expect(queryClient.getQueryData(["projects"])).toEqual({ text: "保留" });
  });

  it("enforces the budget on snapshots cached before installation", () => {
    const queryKey = ["projects", "project-1", "tasks", "existing"] as const;
    queryClient.setQueryData(queryKey, { text: "x".repeat(2048) });

    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 1024, 12);

    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
  });

  it("does not refresh inactive recency for metadata-only updates", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 10_000, 2);
    const firstKey = ["projects", "project-1", "tasks", "first"] as const;
    const secondKey = ["projects", "project-1", "tasks", "second"] as const;
    const thirdKey = ["projects", "project-1", "tasks", "third"] as const;
    queryClient.setQueryData(firstKey, { text: "first" });
    queryClient.setQueryData(secondKey, { text: "second" });

    void queryClient.invalidateQueries({ queryKey: firstKey, exact: true, refetchType: "none" });
    queryClient.setQueryData(thirdKey, { text: "third" });

    expect(queryClient.getQueryData(firstKey)).toBeUndefined();
    expect(queryClient.getQueryData(secondKey)).toEqual({ text: "second" });
  });

  it("reuses the estimate after reopening an unchanged task and rechecks new data", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 1024, 2);
    const queryKey = ["projects", "project-1", "tasks", "reopen"] as const;
    let scans = 0;
    const data = {
      get text() {
        scans += 1;
        return "first";
      },
    };
    queryClient.setQueryData(queryKey, data);
    const observer = new QueryObserver(queryClient, { queryKey, enabled: false });
    const unsubscribe = observer.subscribe(vi.fn());
    const before = scans;
    unsubscribe();
    expect(queryClient.getQueryData(queryKey)).toBe(data);
    expect(scans).toBe(before);

    const close = observer.subscribe(vi.fn());
    queryClient.setQueryData(queryKey, { text: "中".repeat(400) });
    close();
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
  });

  it("refreshes recency without rescanning structurally shared data", () => {
    uninstall = installInactiveSnapshotMemoryLimit(queryClient, 10_000, 2);
    const firstKey = ["projects", "project-1", "tasks", "first"] as const;
    const secondKey = ["projects", "project-1", "tasks", "second"] as const;
    const thirdKey = ["projects", "project-1", "tasks", "third"] as const;
    let scans = 0;
    const data = {
      get text() {
        scans += 1;
        return "first";
      },
    };
    queryClient.setQueryData(firstKey, data, { updatedAt: 1 });
    queryClient.setQueryData(secondKey, { text: "second" }, { updatedAt: 2 });
    queryClient.setQueryData(firstKey, data, { updatedAt: 3 });
    queryClient.setQueryData(thirdKey, { text: "third" }, { updatedAt: 4 });

    expect(queryClient.getQueryData(firstKey)).toBe(data);
    expect(queryClient.getQueryData(secondKey)).toBeUndefined();
    expect(scans).toBe(1);
  });
});
