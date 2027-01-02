import { describe, expect, it, vi } from "vitest";
import {
  acceptTaskEvent,
  createTaskStoreRegistry,
  retainPendingRequest,
  touchedCommandOutputItemKeys,
} from "./task-state.js";

describe("shared task state", () => {
  it("解除配对回收该连接的历史，包括随后才卸载的分屏", () => {
    const registry = createTaskStoreRegistry({
      createStore: () => ({ getState: () => ({ retainedBytes: 5 }) }),
    });
    const local = registry.acquire("p", "t");
    registry.release("p", "t");
    registry.acquire("p", "t", "B");
    registry.release("p", "t", "B");
    const active = registry.acquire("p", "active", "B");
    registry.acquire("p", "active", "B");
    registry.forgetConnection("B");
    expect(registry.peek("p", "t", "B")).toBeUndefined();
    registry.release("p", "active", "B");
    expect(registry.peek("p", "active", "B")).toBe(active);
    registry.release("p", "active", "B");
    expect(registry.peek("p", "active", "B")).toBeUndefined();
    expect(registry.peek("p", "t")).toBe(local);
    expect(registry.retainedBytes).toBe(5);
  });

  it("相同项目任务的不同来源独立，但空闲内存仍受同一上限约束", () => {
    const registry = createTaskStoreRegistry({
      createStore: () => ({ getState: () => ({ retainedBytes: 6 }) }),
      maxRetainedBytes: 10,
    });
    const local = registry.acquire("p", "t");
    const remote = registry.acquire("p", "t", "server");
    expect(remote).not.toBe(local);
    registry.release("p", "t", "server");
    expect(registry.peek("p", "t")).toBe(local);
    expect(registry.peek("p", "t", "server")).toBe(remote);
    registry.release("p", "t");
    expect(registry.peek("p", "t", "server")).toBeUndefined();
    expect(registry.remove("p", "t", "server")).toBe(false);
    expect(registry.remove("p", "t")).toBe(true);
  });
  it("rejects replayed, foreign, and previous-session events", () => {
    const checkpoint = { sessionId: "current", sequence: 5 };
    expect(
      acceptTaskEvent("task", checkpoint, { taskId: "task", sessionId: "current", sequence: 6 }),
    ).toBe(true);
    expect(
      acceptTaskEvent("task", checkpoint, { taskId: "task", sessionId: "current", sequence: 5 }),
    ).toBe(false);
    expect(
      acceptTaskEvent("task", checkpoint, { taskId: "other", sessionId: "current", sequence: 6 }),
    ).toBe(false);
    expect(
      acceptTaskEvent("task", checkpoint, { taskId: "task", sessionId: "old", sequence: 6 }),
    ).toBe(false);
    expect(
      acceptTaskEvent("task", null, { taskId: "task", sessionId: "current", sequence: 6 }),
    ).toBe(false);
  });
  it("retains active requests while bounding terminal requests by completion order", () => {
    let state: {
      pendingRequestIds: readonly string[];
      pendingRequestsById: Record<string, { requestId: string; status: string }>;
    } = { pendingRequestIds: [], pendingRequestsById: {} };
    for (let index = 0; index < 22; index += 1) {
      state = retainPendingRequest(state, { requestId: String(index), status: "resolved" });
    }
    state = retainPendingRequest(state, { requestId: "active", status: "pending" });
    state = retainPendingRequest(state, { requestId: "2", status: "resolved" });
    expect(state.pendingRequestIds).toEqual([
      ...Array.from({ length: 19 }, (_, index) => String(index + 3)),
      "active",
      "2",
    ]);
  });

  it("drops expired ACP questionnaires from events and snapshots", () => {
    const expired = {
      requestId: "question",
      type: "mcp_elicitation",
      mode: "form",
      acp: true,
      status: "expired",
    };
    const approval = { requestId: "approval", type: "tool_approval", status: "expired" };
    const state = retainPendingRequest(
      { pendingRequestIds: [], pendingRequestsById: {} },
      approval,
    );
    const pending = retainPendingRequest(state, { ...expired, status: "pending" });

    expect(retainPendingRequest(pending, expired)).toEqual(state);
    expect(retainPendingRequest(state, expired)).toBe(state);
  });

  it("evicts idle stores by byte budget without evicting active consumers", () => {
    const onEvict = vi.fn();
    const registry = createTaskStoreRegistry({
      createStore: () => ({ getState: () => ({ retainedBytes: 6 }) }),
      maxRetainedBytes: 10,
      onEvict,
    });
    const active = registry.acquire("p", "active");
    registry.acquire("p", "old");
    registry.release("p", "old");
    registry.acquire("p", "new");
    registry.release("p", "new");
    expect(registry.peek("p", "old")).toBeUndefined();
    expect(registry.peek("p", "active")).toBe(active);
    expect(registry.retainedBytes).toBe(6);
    expect(onEvict).toHaveBeenCalledTimes(1);
  });

  it("tracks output keys changed by replayed turn and item events", () => {
    const state = {
      itemKeysByTurnId: { turn: ['["turn","old"]'] },
      commandOutputBytesByItemKey: new Map<string, number>(),
    };
    const next = { ...state, itemKeysByTurnId: { turn: ['["turn","new"]'] } };
    expect(
      touchedCommandOutputItemKeys(state, next, { type: "turn.completed", turnId: "turn" }),
    ).toEqual(['["turn","old"]', '["turn","new"]']);
  });
});
