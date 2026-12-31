import { describe, expect, it } from "vitest";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import { createResponse, eventEnvelope } from "./task-store.test-support.js";

describe("task store notices", () => {
  it("失败原因已随回合展示时，仅移除内容完全重复的错误公告", () => {
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    const payload = {
      code: "acp_notice",
      level: "info",
      severity: "error",
      message: "请升级",
    } as const;
    const turn = store.getState().turnsById["turn-running"];
    if (!turn) throw new Error("缺少运行中的回合");
    store.getState().applyEvents([
      { ...eventEnvelope(11), type: "task.notice", payload },
      {
        ...eventEnvelope(12),
        type: "task.notice",
        payload: { ...payload, description: "请安装新版客户端" },
      },
      {
        ...eventEnvelope(13),
        type: "turn.completed",
        turnId: turn.id,
        payload: { turn: { ...turn, status: "failed", error: payload.message, items: [] } },
      },
    ]);
    expect(store.getState().notices.map((notice) => notice.payload.description)).toEqual([
      "请安装新版客户端",
    ]);
  });

  it("retains runtime warnings alongside other notices", () => {
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    store.getState().applyEvents([
      {
        ...eventEnvelope(11),
        payload: { code: "runtime_warning", level: "warning", message: "Hidden warning" },
        type: "task.notice",
      },
      {
        ...eventEnvelope(12),
        payload: { code: "strict_review_required", level: "warning", message: "Review required" },
        type: "task.notice",
      },
    ]);

    expect(store.getState().notices.map((notice) => notice.payload.code)).toEqual([
      "runtime_warning",
      "strict_review_required",
    ]);
    expect(store.getState().checkpoint?.sequence).toBe(12);
  });
});
