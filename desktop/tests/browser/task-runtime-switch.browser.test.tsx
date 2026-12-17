import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";

import { createResponse } from "../../../apps/web/src/features/conversation/runtime/task-store.test-support.js";
import { useTaskRuntime as useWebRuntime } from "../../../apps/web/src/features/conversation/runtime/use-task-runtime.js";
import { useTaskRuntime as useDesktopRuntime } from "../../src/features/conversation/runtime/use-task-runtime.js";
import { render } from "./render-component.js";

test.each([
  ["Web", useWebRuntime],
  ["桌面", useDesktopRuntime],
] as const)("%s 切换任务首帧隔离旧快照和历史分页，未选任务时不等待", async (_, useRuntime) => {
  const queryClient = new QueryClient();
  const first = createResponse({ turnsNextCursor: "older" });
  const failure = new Error("快照读取失败");
  const historyFailure = new Error("历史读取失败");
  const projectRuntime = {
    client: {
      async readTask(_projectId: string, taskId: string, options: { cursor?: string }) {
        if (options.cursor) throw historyFailure;
        if (taskId === "task-2") throw failure;
        return first;
      },
    },
    resumeTaskStore: () => undefined,
    attachTaskStore(response: typeof first, store: NonNullable<ReturnType<typeof useWebRuntime>["store"]>) {
      store.getState().hydrate(response);
      return () => {};
    },
  } as unknown as Parameters<typeof useWebRuntime>[2] & Parameters<typeof useDesktopRuntime>[2];
  const frames: ReturnType<typeof useRuntime>[] = [];
  function Probe({ taskId }: { taskId: string | undefined }) {
    const runtime = useRuntime("project-1", taskId, projectRuntime);
    // 记录每次提交，避免后续 Effect 取得新 Store 后掩盖切换首帧。
    useLayoutEffect(() => {
      frames.push(runtime);
    });
    return null;
  }
  const view = (taskId?: string) => (
    <QueryClientProvider client={queryClient}>
      <Probe taskId={taskId} />
    </QueryClientProvider>
  );
  await using screen = await render(view("task-1"));
  await vi.waitFor(() =>
    expect(frames.at(-1)).toMatchObject({
      activeTurnId: "turn-running",
      metadata: { id: "task-1" },
      isPending: false,
      hasOlderHistory: true,
    }),
  );
  await frames.at(-1)!.loadOlderHistory();
  await vi.waitFor(() => expect(frames.at(-1)?.olderHistoryError).toBe(historyFailure));

  expect(frames[0]?.isPending).toBe(true);
  frames.length = 0;
  await screen.rerender(view("task-2"));
  expect(frames[0]).toMatchObject({
    isPending: true,
    store: undefined,
    metadata: undefined,
    activeTurnId: undefined,
    hasOlderHistory: false,
    isLoadingOlderHistory: false,
    olderHistoryError: null,
    itemStructureRevision: 0,
    writeAccess: "checking",
    error: null,
  });
  await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({ error: failure, isPending: false }));

  frames.length = 0;
  await screen.rerender(view());
  expect(frames[0]).toMatchObject({ isPending: false, error: null, metadata: undefined, store: undefined });
});
