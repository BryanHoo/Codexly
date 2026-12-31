import type { AgentEvent, AgentTaskSnapshotResponse } from "@/protocol/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DetailViewUpdateGate } from "@codexly/frontend-core/application-visibility";
import type { TaskStore } from "@codexly/client/runtime/task-store";
import { TaskEventTarget } from "@codexly/client/runtime/project-runtime-recovery";

class FakeUpdateGate implements DetailViewUpdateGate {
  readonly #listeners = new Set<() => void>();
  #suspended = true;

  public isSuspended(): boolean {
    return this.#suspended;
  }

  public subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public resume(): void {
    this.#suspended = false;
    for (const listener of this.#listeners) listener();
  }

  public suspend(): void {
    this.#suspended = true;
    for (const listener of this.#listeners) listener();
  }
}

function createEvent(sequence: number, delta: string): AgentEvent {
  return {
    itemId: "item-1",
    payload: { delta },
    provider: "codex",
    sequence,
    sessionId: "session-1",
    taskId: "task-1",
    timestamp: "2026-08-29T00:00:00.000Z",
    turnId: "turn-1",
    type: "message.delta",
    version: 2,
  };
}

describe("TaskEventTarget 后台暂停", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("WebView 隐藏但详情未暂停时定时提交后续 Delta", () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "hidden" }));
    const applyEvents = vi.fn();
    const state = {
      applyEvents,
      checkpoint: { sequence: 0, sessionId: "session-1" },
      setConnectionState: vi.fn(),
      setError: vi.fn(),
      taskId: "task-1",
    };
    const gate = new FakeUpdateGate();
    gate.resume();
    const target = new TaskEventTarget(
      { getState: () => state } as unknown as TaskStore,
      vi.fn(),
      vi.fn(),
      gate,
    );

    target.apply(createEvent(1, "hello "));
    target.apply(createEvent(2, "world"));
    expect(applyEvents).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(250);
    expect(applyEvents).toHaveBeenCalledWith([expect.objectContaining({ sequence: 2 })]);

    target.dispose();
  });

  it("已排队的帧随隐藏切换，并在详情暂停时取消后台计时器", () => {
    vi.useFakeTimers();
    const visibility = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", visibility);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    const cancelFrame = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    const state = { applyEvents: vi.fn(), taskId: "task-1" };
    const gate = new FakeUpdateGate();
    gate.resume();
    const target = new TaskEventTarget(
      { getState: () => state } as unknown as TaskStore,
      vi.fn(), vi.fn(), gate,
    );
    target.apply(createEvent(1, "hello "));
    target.apply(createEvent(2, "world"));
    visibility.visibilityState = "hidden";
    visibility.dispatchEvent(new Event("visibilitychange"));
    expect(cancelFrame).toHaveBeenCalledWith(1);
    expect(vi.getTimerCount()).toBe(1);
    gate.suspend();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(state.applyEvents).toHaveBeenCalledTimes(1);
    gate.resume();
    expect(state.applyEvents).toHaveBeenCalledTimes(2);
    expect(state.applyEvents).toHaveBeenLastCalledWith([createEvent(2, "world")]);
    target.dispose();
  });

  it("暂停期间不更新详细 Store，并在恢复时单次提交合并事件", () => {
    const applyEvents = vi.fn();
    const state = {
      applyEvents,
      checkpoint: { sequence: 0, sessionId: "session-1" },
      setConnectionState: vi.fn(),
      setError: vi.fn(),
      taskId: "task-1",
    };
    const store = { getState: () => state } as unknown as TaskStore;
    const gate = new FakeUpdateGate();
    const target = new TaskEventTarget(store, vi.fn(), vi.fn(), gate);

    target.apply(createEvent(1, "hello "));
    target.apply(createEvent(2, "world"));
    expect(applyEvents).not.toHaveBeenCalled();

    gate.resume();
    expect(applyEvents).toHaveBeenCalledTimes(1);
    expect(applyEvents.mock.calls[0]?.[0]).toMatchObject([
      { payload: { delta: "hello world" }, sequence: 2 },
    ]);

    target.dispose();
  });

  it.each(["前台恢复", "后台快照"])("缓冲溢出后%s不再回放过期连接态", async (reason) => {
    vi.useFakeTimers();
    const state = {
      reconcile: vi.fn(),
      setConnectionState: vi.fn(),
      setError: vi.fn(),
      taskId: "task-1",
    };
    const gate = new FakeUpdateGate();
    const response = {
      checkpoint: { sequence: 1, sessionId: "session-1" },
      snapshot: { id: "task-1", projectId: "project-1" },
    } as AgentTaskSnapshotResponse;
    const target = new TaskEventTarget(
      { getState: () => state } as unknown as TaskStore,
      async () => response,
      (snapshot, recovered) => recovered.reconcileSnapshot(snapshot),
      gate,
    );
    target.setConnectionState("reconnecting");
    target.apply(createEvent(1, "x".repeat(1_048_577)));
    if (reason === "后台快照") target.reconcileSnapshot(response);
    gate.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.reconcile).toHaveBeenCalledOnce();
    const expectedCalls = reason === "后台快照" ? [] : [["reconnecting"]];
    expect(state.setConnectionState.mock.calls).toEqual(expectedCalls);

    target.setConnectionState("connected");
    gate.suspend();
    gate.resume();
    expect(state.setConnectionState).toHaveBeenLastCalledWith("connected");
    target.dispose();
  });

  it.each(["刷新", "断线恢复", "历史补齐"])("暂停期间%s，回到前台只提交一次快照后的回放和实时消息", async (reason) => {
    vi.useFakeTimers();
    const reconcile = vi.fn();
    const setConnectionState = vi.fn();
    const state = {
      applyEvents: vi.fn(),
      checkpoint: { sequence: 0, sessionId: "session-1" },
      reconcile,
      setConnectionState,
      setError: vi.fn(),
      taskId: "task-1",
    };
    const store = { getState: () => state } as unknown as TaskStore;
    const gate = new FakeUpdateGate();
    const response = {
      checkpoint: { sequence: 4, sessionId: "session-1" },
      snapshot: { id: "task-1", projectId: "project-1" },
    } as AgentTaskSnapshotResponse;
    const replay = createEvent(5, "replay");
    const target = new TaskEventTarget(store, async () => response, (snapshot, recovered) => {
      recovered.reconcileSnapshot(snapshot);
      recovered.apply(replay);
    }, gate);

    if (reason === "历史补齐") {
      target.apply({
        provider: "codex", sessionId: "session-1", sequence: 4, version: 2,
        timestamp: "2026-12-13T09:30:00.000Z", taskId: "task-1",
        type: "acp.write_access.updated", payload: { access: "writable", historyChanged: true },
      });
      await vi.advanceTimersByTimeAsync(0);
    } else if (reason === "断线恢复") {
      target.requestRecovery();
      await vi.advanceTimersByTimeAsync(0);
    } else {
      target.apply(createEvent(4, "before snapshot"));
      target.apply(replay);
      target.reconcileSnapshot(response);
      target.apply(replay);
    }
    target.apply(createEvent(6, " live"));
    target.setConnectionState("connected");
    expect(state.applyEvents).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(setConnectionState).not.toHaveBeenCalled();

    gate.resume();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(setConnectionState).toHaveBeenCalledWith("connected");
    expect(state.applyEvents).toHaveBeenCalledWith([
      expect.objectContaining({ payload: { delta: "replay live" }, sequence: 6 }),
    ]);

    target.dispose();
  });
});
