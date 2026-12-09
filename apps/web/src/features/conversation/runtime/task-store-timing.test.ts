import type { AgentEvent, AgentItem, AgentTurn } from "@codexly/protocol";
import { TurnOutputRates } from "@codexly/frontend-core/turn-output-rate";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTaskStore } from "./task-store.js";
import {
  createPendingRequest,
  createResponse,
  eventEnvelope,
  timestamp,
} from "./task-store.test-support.js";

describe("回合累计输出速率", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  type RateEvent = Extract<
    AgentEvent,
    {
      type:
        | "message.delta"
        | "reasoning.delta"
        | "usage.updated"
        | "item.started"
        | "item.completed"
        | "pending_request.created"
        | "pending_request.resolved";
    }
  >;
  type RateUpdate<Event = RateEvent> = Event extends RateEvent
    ? Omit<Event, keyof ReturnType<typeof eventEnvelope> | "turnId">
    : never;

  function setup() {
    vi.useFakeTimers();
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    const state = store.getState();
    const rates = new TurnOutputRates();
    state.turnOutputRates.current = rates;
    const turnId = "turn-running";
    const start = Date.parse(timestamp);
    // 模拟客户端比服务端快一分钟，批量到达时仍按服务端事件间隔计量。
    const tick = (elapsed: number) => vi.setSystemTime(start + 60_000 + elapsed);
    tick(0);
    let sequence = 10;
    const send = (elapsed: number, event: RateUpdate) => {
      state.applyEvents([
        {
          ...eventEnvelope(++sequence),
          turnId,
          ...event,
          timestamp: new Date(start + elapsed).toISOString(),
        },
      ]);
    };
    const reply = (elapsed: number, delta: string, itemId = "message-running") => {
      send(elapsed, { type: "message.delta", itemId, payload: { delta } });
    };
    const usage = (elapsed: number, outputTokens: number) => {
      send(elapsed, {
        type: "usage.updated",
        payload: {
          usage: { usedTokens: 5000, contextWindow: 10000 },
          outputTokens,
        },
      });
    };
    return { rate: () => rates.read(turnId), reply, send, state, tick, usage };
  }

  it("从首包开始计入所有前台输出，满一秒后即使没有新事件也会刷新", () => {
    const { rate, reply, send, state, tick } = setup();
    expect(rate()).toBeNull();
    tick(3_000);
    reply(3_000, "x".repeat(400));
    tick(3_999);
    expect(rate()).toBeNull();
    tick(4_000);
    expect(rate()).toBe(100);
    tick(9_000);
    send(9_000, {
      type: "reasoning.delta",
      itemId: "reasoning",
      payload: { delta: "思考中。".repeat(10), field: "content" },
    });
    reply(9_000, "忽略", "acp:message:user:echo");
    reply(9_000, "忽略", "acp:child:other:acp:message:assistant:reply");
    reply(9_000, "忽略", "acp:delegation:output");
    expect(rate()).toBeCloseTo(130 / 6);

    state.reconcile({ ...createResponse(), checkpoint: { sessionId: "session-1", sequence: 15 } });
    expect(rate()).toBeCloseTo(130 / 6);
    state.hydrate(createResponse());
    expect(rate()).toBeNull();
  });

  it("排除工具和审批等待，按批次内事件时间继续累计", () => {
    const { rate, reply, send, tick, usage } = setup();
    const tool = { id: "tool", type: "tool", name: "read", status: "running" } as const;
    const pending = createPendingRequest();
    const resolved = createPendingRequest("resolved");

    reply(0, "x".repeat(200));
    // 三个事件的客户端接收时间相同，首段有效耗时仍为两秒。
    reply(1_000, "x".repeat(200));
    send(2_000, { type: "item.started", itemId: tool.id, payload: { item: tool } });
    expect(rate()).toBe(50);
    tick(7_000);
    usage(7_000, 100);
    expect(rate()).toBe(50);
    send(7_000, {
      type: "item.completed",
      itemId: tool.id,
      payload: { item: { ...tool, status: "completed" } },
    });
    send(8_000, {
      type: "pending_request.created",
      itemId: pending.itemId,
      payload: { request: pending },
    });
    tick(10_000);
    send(10_000, {
      type: "pending_request.resolved",
      itemId: resolved.itemId,
      payload: { request: resolved },
    });
    expect(rate()).toBe(50);
    // 明确等模型再次输出，即使工具结束或审批通过也不会提前计时。
    tick(11_000);
    reply(11_000, "x".repeat(400));
    tick(12_000);
    expect(rate()).toBeCloseTo(200 / 3);

    send(12_000, {
      type: "pending_request.created",
      itemId: pending.itemId,
      payload: { request: pending },
    });
    tick(15_000);
    expect(rate()).toBeCloseTo(200 / 3);
    send(15_000, {
      type: "pending_request.resolved",
      itemId: resolved.itemId,
      payload: { request: resolved },
    });
    reply(15_000, "x".repeat(200));
    tick(16_000);
    expect(rate()).toBe(62.5);
  });

  it("用累计上报校正估算，并计入上报后新增的文本", () => {
    const { rate, reply, tick, usage } = setup();
    usage(0, 0);
    tick(1_000);
    expect(rate()).toBeNull();
    reply(1_000, "x".repeat(80));
    tick(2_000);
    expect(rate()).toBe(20);
    usage(2_000, 60);
    expect(rate()).toBe(60);
    tick(2_500);
    reply(2_500, "x".repeat(120));
    expect(rate()).toBe(60);
    usage(2_500, 90);
    expect(rate()).toBe(60);
    tick(3_000);
    usage(3_000, 0);
    expect(rate()).toBe(25);
  });
});

describe("streamed tool timing", () => {
  it("records file changes but does not invent reasoning timing", () => {
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    const file: Extract<AgentItem, { type: "file_change" }> = {
      id: "files-1",
      changes: [],
      status: "running",
      type: "file_change",
    };
    const reasoning = {
      id: "reasoning-1",
      content: "",
      summary: "思考",
      type: "reasoning",
    } as const;
    for (const [sequence, type, item] of [
      [11, "item.started", file],
      [12, "item.completed", { ...file, status: "completed" }],
      [13, "item.completed", reasoning],
    ] as const) {
      store.getState().applyEvents([
        {
          ...eventEnvelope(sequence),
          itemId: item.id,
          payload: { item },
          timestamp: sequence === 11 ? "2026-07-28T00:00:01.000Z" : "2026-07-28T00:00:03.500Z",
          turnId: "turn-running",
          type,
        },
      ]);
    }
    expect(store.getState().turnsById["turn-running"]?.itemTimings).toEqual({
      [file.id]: {
        startedAtMs: Date.parse("2026-07-28T00:00:01.000Z"),
        completedAtMs: Date.parse("2026-07-28T00:00:03.500Z"),
      },
    });
  });
  it("records tool events before the turn completes and retains them afterward", () => {
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    const item = { id: "tool-1", name: "read_file", status: "running", type: "tool" } as const;
    const startedAt = "2026-07-28T00:00:01.000Z";
    const completedAt = "2026-07-28T00:00:03.500Z";

    store.getState().applyEvents([
      {
        ...eventEnvelope(11),
        itemId: item.id,
        payload: { item },
        timestamp: startedAt,
        turnId: "turn-running",
        type: "item.started",
      },
    ]);
    expect(store.getState().turnsById["turn-running"]?.itemTimings?.[item.id]).toEqual({
      startedAtMs: Date.parse(startedAt),
    });

    store.getState().applyEvents([
      {
        ...eventEnvelope(12),
        itemId: item.id,
        payload: { item: { ...item, status: "completed" } },
        timestamp: completedAt,
        turnId: "turn-running",
        type: "item.completed",
      },
    ]);
    expect(store.getState().turnsById["turn-running"]?.itemTimings?.[item.id]).toEqual({
      startedAtMs: Date.parse(startedAt),
      completedAtMs: Date.parse(completedAt),
    });

    const terminalTurn: AgentTurn = {
      completedAt,
      error: null,
      id: "turn-running",
      itemTimings: { [item.id]: { completedAtMs: Date.parse(completedAt) } },
      items: [{ ...item, status: "completed" }],
      startedAt: timestamp,
      status: "completed",
    };
    store.getState().applyEvents([
      {
        ...eventEnvelope(13),
        payload: { turn: terminalTurn },
        timestamp: completedAt,
        turnId: "turn-running",
        type: "turn.completed",
      },
    ]);
    expect(store.getState().reconstructSnapshot()?.turns[1]?.itemTimings?.[item.id]).toEqual({
      startedAtMs: Date.parse(startedAt),
      completedAtMs: Date.parse(completedAt),
    });

    store.getState().reconcile({
      ...createResponse(),
      checkpoint: { sequence: 14, sessionId: "session-1" },
    });
    expect(store.getState().turnsById["turn-running"]?.itemTimings?.[item.id]).toEqual({
      startedAtMs: Date.parse(startedAt),
      completedAtMs: Date.parse(completedAt),
    });
  });
});
