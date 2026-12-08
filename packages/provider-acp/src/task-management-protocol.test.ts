import { expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { fixture } from "./provider.test-support.js";

const oldTurn = {
  id: "old",
  status: "completed" as const,
  startedAt: null,
  completedAt: null,
  error: null,
  items: [
    { id: "old-reply", type: "message" as const, role: "assistant" as const, text: "原始历史正文" },
  ],
};

it.each(["codex", "claude"] as const)("%s 未声明原生删除能力时仍能移除应用任务", async (engine) => {
  const remove = vi.fn(() => ({}));
  const f = await fixture(engine, undefined, undefined, { deleteSession: remove });
  f.tasks.set("t", {
    id: "t",
    provider: engine,
    projectId: "project",
    sessionId: "native-old",
    cwd: "/workspace",
    title: "历史",
    updatedAt: 1,
    archived: false,
    pinned: false,
    status: "idle",
  });
  await f.history.append("t", oldTurn);
  await f.provider.deleteTask("t");
  expect(f.tasks.has("t")).toBe(false);
  expect((await f.history.read("t")).turns).toEqual([]);
  expect(remove).not.toHaveBeenCalled();
  expect(f.loaded).not.toHaveBeenCalled();
  expect(f.created).not.toHaveBeenCalled();
});

it("应用删除不等待原生删除回执", async () => {
  const response = Promise.withResolvers<Record<string, never>>();
  const removed = vi.fn((sessionId: string) => {
    if (sessionId !== "native-old") throw new Error("错误的原生删除身份");
    return response.promise;
  });
  const f = await fixture("claude", undefined, undefined, {
    capabilities: { sessionCapabilities: { delete: {} } },
    deleteSession: removed,
  });
  f.tasks.set("t", {
    id: "t",
    provider: "claude",
    projectId: "project",
    sessionId: "native-old",
    cwd: "/workspace",
    title: "历史",
    updatedAt: 1,
    archived: false,
    pinned: false,
    status: "idle",
  });
  await f.history.append("t", oldTurn);
  const events: string[] = [];
  f.provider.subscribeEvents((event) => {
    events.push(event.type);
  });
  try {
    await f.provider.deleteTask("t");
    expect(f.tasks.has("t")).toBe(false);
    expect((await f.history.read("t")).turns).toEqual([]);
    expect(events).toEqual(["task.removed"]);
    await vi.waitFor(() => {
      expect(removed).toHaveBeenCalledExactlyOnceWith("native-old");
    });
    expect(f.loaded).not.toHaveBeenCalled();
    expect(f.created).not.toHaveBeenCalled();
  } finally {
    response.reject(new acp.RequestError(-32603, "原生删除失败"));
  }
});
