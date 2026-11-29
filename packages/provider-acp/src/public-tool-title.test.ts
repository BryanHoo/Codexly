import { AgentTurnSchema, type AgentTurn } from "@codexly/protocol";
import type { AgentProviderEventListener } from "@codexly/core";
import { Value } from "@sinclair/typebox/value";
import { expect, it, vi } from "vitest";
import { AcpEventProjection } from "./event-projection.js";
import type { AcpHistory } from "./history.js";
import { readAcpTaskSnapshot } from "./task-snapshot.js";

it("将空白工具标题转换为可交付的事件，并保留已知工具名称", () => {
  const emit = vi.fn<AgentProviderEventListener>();
  const projection = new AcpEventProjection("task", "turn", emit);
  projection.update({ sessionUpdate: "tool_call", toolCallId: "read", title: "Read file" });
  projection.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "read",
    status: "completed",
    rawOutput: "读取结果",
  });
  projection.update({ sessionUpdate: "tool_call", toolCallId: "other", title: "   " });
  projection.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "other",
    title: "",
    status: "completed",
  });
  projection.finish("end_turn");

  expect(emit.mock.calls[1]?.[0]).toMatchObject({
    type: "item.completed",
    payload: { item: { name: "Read file", output: "读取结果" } },
  });
  expect(emit.mock.calls[2]?.[0]).toMatchObject({
    payload: { item: { name: "Tool" } },
  });
  expect(emit.mock.calls[3]?.[0]).toMatchObject({
    payload: { item: { name: "Tool" } },
  });
  const completion = emit.mock.lastCall?.[0];
  expect(
    completion?.type === "turn.completed" && Value.Check(AgentTurnSchema, completion.payload.turn),
  ).toBe(true);
});

it("重新打开 CodeFree O 时返回含旧空标题工具的合法历史，不触发原生回放", async () => {
  const turn: AgentTurn = {
    id: "saved",
    items: [
      { id: "tool", type: "tool", name: "", status: "completed", output: "已保存输出" },
      { id: "answer", type: "message", role: "assistant", text: "已保存正文" },
    ],
    status: "completed",
    error: null,
    startedAt: null,
    completedAt: null,
  };
  const history = {
    read: vi.fn(() => Promise.resolve({ turns: [turn], cursor: "older" })),
  } as unknown as AcpHistory;
  const load = vi.fn(() => Promise.resolve());
  const engine = "acp-codefree-o";
  const snapshot = await readAcpTaskSnapshot(
    {
      id: "task",
      projectId: "project",
      title: "历史",
      cwd: "/project",
      provider: engine,
      sessionId: "session",
      updatedAt: 1,
      pinned: false,
      archived: false,
      status: "idle",
    },
    { checkWriteAccess: true },
    {
      engine,
      history,
      load,
      active: () => undefined,
      contextUsage: () => null,
      pending: () => [],
      sessionState: () => undefined,
    },
  );

  expect(snapshot).toMatchObject({
    engine,
    runtime: "acp",
    turnsNextCursor: "older",
    turns: [
      {
        id: "saved",
        items: [{ id: "tool", name: "Tool", output: "已保存输出" }, turn.items[1]],
      },
    ],
  });
  expect(Value.Check(AgentTurnSchema, snapshot.turns[0])).toBe(true);
  expect(turn.items[0]).toHaveProperty("name", "");
  expect(load).not.toHaveBeenCalled();
});
