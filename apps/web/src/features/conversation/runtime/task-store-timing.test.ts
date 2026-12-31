import { hasSubmittedPrompt } from "@codexly/frontend-core/message-identity";
import type { AgentEvent, AgentItem, AgentTurn } from "@codexly/protocol";
import { TurnOutputRates } from "@codexly/frontend-core/turn-output-rate";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTaskStore } from "@codexly/client/runtime/task-store";
import {
  createPendingRequest,
  createResponse,
  eventEnvelope,
  timestamp,
} from "./task-store.test-support.js";

describe("回合近期输出速率", () => {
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
    const reading = () => rates.read(turnId);
    return {
      store,
      rate: () => reading()?.value ?? null,
      reading,
      reply,
      send,
      state,
      tick,
      usage,
    };
  }

  it("补齐本地提交保留首轮速率，后续检查不读取正文", () => {
    const { store, rate, reply, tick } = setup();
    tick(3000);
    reply(3000, "x".repeat(400));
    tick(4000);
    const state = store.getState();
    const snapshot = state.reconstructSnapshot();
    if (!snapshot || !state.checkpoint) throw new Error("缺少任务快照");
    const turn = snapshot.turns.find((item) => item.id === "turn-running");
    if (!turn) throw new Error("缺少运行中回合");
    expect(hasSubmittedPrompt(state, turn.id, false)).toBe(false);
    turn.items.unshift({ id: "submitted", role: "user", type: "message", text: "继续" });
    state.applySubmittedSnapshot({ checkpoint: state.checkpoint, snapshot });
    expect(rate()).toBe(100);
    const current = store.getState();
    const reads = Array.from(current.itemStoresByKey.values(), (item) => vi.spyOn(item, "read"));
    expect(hasSubmittedPrompt(current, turn.id, false)).toBe(true);
    expect(hasSubmittedPrompt(current, turn.id, true)).toBe(false);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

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
    expect(rate()).toBe(100);
    tick(10_000);
    expect(rate()).toBe(30);

    state.reconcile({ ...createResponse(), checkpoint: { sessionId: "session-1", sequence: 15 } });
    expect(rate()).toBe(30);
    state.hydrate(createResponse());
    expect(rate()).toBeNull();
  });

  it("排除工具和审批等待，按批次内事件时间分段采样", () => {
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
    expect(rate()).toBe(100);

    send(12_000, {
      type: "pending_request.created",
      itemId: pending.itemId,
      payload: { request: pending },
    });
    tick(15_000);
    expect(rate()).toBe(100);
    send(15_000, {
      type: "pending_request.resolved",
      itemId: resolved.itemId,
      payload: { request: resolved },
    });
    reply(15_000, "x".repeat(200));
    tick(16_000);
    expect(rate()).toBe(50);
  });

  it("连续输出时只取最近三秒的样本并平滑速率变化", () => {
    const { reading, reply, tick } = setup();
    for (let second = 0; second < 4; second++) {
      reply(second * 1_000, "x".repeat(second === 0 ? 400 : 160));
    }
    tick(4_000);
    // 三秒滚动均值为 100、70、60、40，平滑后依次为 100、88、76.8、62.08。
    expect(reading()?.value).toBeCloseTo(62.08);
    expect(reading()?.estimated).toBe(true);
    const last = reading();
    tick(20_000);
    expect(reading()).toBe(last);
  });

  it("输出停顿九秒不拉低读数，恢复后重新采样", () => {
    const { reading, reply, tick } = setup();
    for (const start of [0, 10_000]) {
      for (let i = 0; i < 10; i++) {
        tick(start + i * 100);
        reply(start + i * 100, "x".repeat(20));
      }
      tick(start + 1_000);
      expect(reading()).toEqual({ value: 50, estimated: true });
      tick(start + 10_000);
      expect(reading()).toEqual({ value: 50, estimated: true });
    }
  });

  it("优先采用同段累计上报的增量，计数回退时恢复文本估算", () => {
    const { reading, reply, tick, usage } = setup();
    usage(0, 0);
    tick(1_000);
    expect(reading()).toBeNull();
    reply(1_000, "x".repeat(80));
    tick(2_000);
    expect(reading()).toEqual({ value: 20, estimated: true });
    usage(2_000, 60);
    expect(reading()).toEqual({ value: 60, estimated: false });
    reply(2_000, "x".repeat(120));
    tick(3_000);
    usage(3_000, 0);
    expect(reading()).toEqual({ value: 25, estimated: true });
  });

  it("不规则的密集上报不会误触发空闲，重复上报不增加生成时间", () => {
    const { reading, usage } = setup();
    usage(0, 0);
    usage(900, 45);
    usage(1_800, 90);
    expect(reading()).toEqual({ value: 50, estimated: false });
    usage(2_900, 90);
    usage(3_500, 400);
    expect(reading()).toEqual({ value: 50, estimated: false });
  });

  it("仅有用量上报时按增量计量，长停顿后的累计值只作为新基线", () => {
    const { reading, usage } = setup();
    usage(0, 1_000);
    expect(reading()).toBeNull();
    usage(1_000, 1_060);
    expect(reading()).toEqual({ value: 60, estimated: false });
    usage(2_000, 1_060);
    usage(3_000, 1_800);
    expect(reading()).toEqual({ value: 60, estimated: false });
    usage(4_000, 1_840);
    expect(reading()).toEqual({ value: 40, estimated: false });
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
