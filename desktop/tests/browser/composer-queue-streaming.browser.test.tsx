import { taskQueueQueryKey } from "@codexly/frontend-core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { expect, test, vi } from "vitest";

import { createTaskStore as createWebStore } from "../../../apps/web/src/features/conversation/runtime/task-store.js";
import {
  createResponse,
  eventEnvelope,
} from "../../../apps/web/src/features/conversation/runtime/task-store.test-support.js";
import { useComposerQueue as useWebQueue } from "../../../apps/web/src/features/workbench/hooks/use-composer-queue.js";
import { createTaskStore as createDesktopStore } from "../../src/features/conversation/runtime/task-store.js";
import { useComposerQueue as useDesktopQueue } from "../../src/features/workbench/hooks/use-composer-queue.js";
import { render } from "./render-component.js";

type QueueOptions = Parameters<typeof useWebQueue>[0] & Parameters<typeof useDesktopQueue>[0];
type Snapshot = Parameters<typeof createWebStore>[1] & Parameters<typeof createDesktopStore>[1];

test.each([
  ["Web", useWebQueue, createWebStore],
  ["桌面", useDesktopQueue, createDesktopStore],
] as const)("%s 正文增量不重渲染输入区，用户消息和回合失败仍清理等待项", async (_, useQueue, createStore) => {
  const identity = { projectId: "project-1", taskId: "task-1" };
  const store = createStore(identity, createResponse() as Snapshot);
  const queryClient = new QueryClient();
  queryClient.setQueryData(taskQueueQueryKey(identity.projectId, identity.taskId), []);
  const turnId = "turn-running";
  const rendered = vi.fn();
  function Harness() {
    const queue = useQueue({
      ...identity,
      activeTurnId: turnId,
      client: {} as QueueOptions["client"],
      handleAttachmentsChange: vi.fn(),
      replacePromptContent: vi.fn(),
      routeScope: "project-1:task-1",
      runtime: { store } as QueueOptions["runtime"],
      skillEditorRef: { current: null },
      skills: [],
    });
    rendered();
    return (
      <button
        onClick={() =>
          queue.onSteerAccepted({
            files: [],
            skills: [],
            text: queue.queuedPrompts.length === 0 ? "继续" : "补充",
            turnId,
            userMessageIds: [],
          })
        }
      >
        等待 {queue.queuedPrompts.length}
      </button>
    );
  }

  await using screen = await render(
    <QueryClientProvider client={queryClient}>
      <Harness />
    </QueryClientProvider>,
  );
  const button = screen.getByRole("button");
  let sequence = 10;
  const batchSize = 60;
  const stream = () => {
    rendered.mockClear();
    // 每次单独提交，避免 React 批处理掩盖逐帧重渲染。
    for (let i = 0; i < batchSize; i++) {
      flushSync(() =>
        store.getState().applyEvents([
          {
            ...eventEnvelope(++sequence),
            turnId,
            type: "message.delta",
            itemId: "message-running",
            payload: { delta: "x" },
          },
        ]),
      );
    }
    expect(rendered).not.toHaveBeenCalled();
  };

  stream();
  await button.click();
  await expect.element(button).toHaveTextContent("等待 1");
  stream();
  await button.click();
  await expect.element(button).toHaveTextContent("等待 2");
  flushSync(() =>
    store.getState().applyEvents([
      {
        ...eventEnvelope(++sequence),
        turnId,
        type: "item.started",
        itemId: "user",
        payload: { item: { type: "message", role: "user", id: "user", text: "继续" } },
      },
    ]),
  );
  await expect.element(button).toHaveTextContent("等待 1");
  stream();
  flushSync(() =>
    store.getState().applyEvents([
      {
        ...eventEnvelope(++sequence),
        turnId,
        type: "provider.error",
        payload: { message: "失败", willRetry: false },
      },
    ]),
  );
  await expect.element(button).toHaveTextContent("等待 0");
  expect(store.getState().getItem("message-running", turnId)).toMatchObject({
    text: `开始${"x".repeat(3 * batchSize)}`,
  });
});
