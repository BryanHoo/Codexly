import type { AgentTaskSnapshotResponse } from "@codexly/protocol";
import { expect, test, vi } from "vitest";
import { createTaskStore } from "./task-store.js";

const identity = { projectId: "project", taskId: "task" };
const timestamp = "2026-11-03T00:00:00Z";
function response(status: "running" | "interrupted" = "running", sessionId = "session") {
  return {
    checkpoint: { sessionId, sequence: 0 },
    snapshot: {
      ...identity,
      id: identity.taskId,
      title: "中断恢复",
      pinned: false,
      updatedAt: timestamp,
      status: status === "running" ? "running" : "idle",
      contextUsage: null,
      goal: null,
      plan: null,
      settings: {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        model: "model",
        reasoningEffort: "high",
        sandboxMode: "workspace-write",
      },
      pendingRequests: [],
      turnsNextCursor: null,
      turns: [
        {
          id: "turn",
          status,
          startedAt: timestamp,
          completedAt: null,
          error: null,
          items: [
            {
              id: "process",
              type: "message",
              role: "assistant",
              phase: "commentary",
              text: "正在处理",
            },
          ],
        },
      ],
    },
  } satisfies AgentTaskSnapshotResponse;
}
const answer = {
  id: "answer",
  type: "message",
  role: "assistant",
  phase: "final_answer",
  text: "已生成的部分结果",
} as const;
const key = 'codeagent.interrupted-reply.v1:["project","task","turn"]';

test("初始快照身份不符时不读取中断正文", () => {
  const storage = { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() };
  const initial = response("interrupted");
  initial.snapshot.projectId = "other-project";
  expect(() => createTaskStore(identity, initial, storage)).toThrow(
    "Task store identity does not match",
  );
  expect(storage.getItem).not.toHaveBeenCalled();
});

test("中断终态的空占位不清除已显示的增量，也不再把正文写到客户端", () => {
  const storage = { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() };
  const store = createTaskStore(identity, response(), storage);
  const envelope = {
    version: 2 as const,
    provider: "codex",
    ...identity,
    turnId: "turn",
    sessionId: "session",
    timestamp,
  };
  const terminal = response("interrupted").snapshot.turns[0];
  if (!terminal) throw new Error("缺少中断回合");
  const placeholder = { ...answer, text: "" };
  store.getState().applyEvents([
    {
      ...envelope,
      sequence: 1,
      type: "item.started",
      itemId: answer.id,
      payload: { item: placeholder },
    },
    {
      ...envelope,
      sequence: 2,
      type: "message.delta",
      itemId: answer.id,
      payload: { delta: answer.text },
    },
    {
      ...envelope,
      sequence: 3,
      type: "turn.completed",
      payload: { turn: { ...terminal, items: [...terminal.items, placeholder] } },
    },
  ]);
  expect(store.getState().getItem("answer", "turn")).toMatchObject(answer);
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(storage.removeItem).not.toHaveBeenCalled();
});

test("旧版设备记录只补充同一中断回合，重连和刷新不丢失过程信息", () => {
  const storage = {
    getItem: (name: string) => (name === key ? JSON.stringify([answer]) : null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  };
  const history = response("interrupted", "new-session");
  const restored = createTaskStore(identity, history, storage);
  expect(restored.getState().getItem("answer", "turn")).toMatchObject(answer);
  expect(restored.getState().getItem("process", "turn")).toMatchObject({ text: "正在处理" });
  restored.getState().hydrate(history);
  expect(restored.getState().getItem("answer", "turn")).toMatchObject(answer);
  restored.getState().reconcile(history);
  expect(restored.getState().getItem("answer", "turn")).toMatchObject(answer);
  expect(storage.setItem).not.toHaveBeenCalled();
});
