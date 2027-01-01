import { eventEnvelope } from "./task-store.test-support.js";
import * as visibility from "@codexly/frontend-core/application-visibility";
import type { AgentEvent } from "@codexly/protocol";
import { createProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import { TaskEventTarget } from "@codexly/client/runtime/project-runtime-recovery";
import { AgentEventBuffer } from "@codexly/client/runtime/task-runtime";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import { afterEach, expect, it, vi } from "vitest";
import {
  createClientHarness,
  createMessageDeltaEvent,
  createSnapshotResponse,
  createTurnCompletedEvent,
} from "./project-runtime.test-support.js";

const identity = { projectId: "project-1", taskId: "task-1" };
const turnId = "turn-task-1";
const meta = { ...eventEnvelope(1), sessionId: "runtime-1" };
const envelope = {
  ...meta,
  turnId,
  itemId: "item",
};

afterEach(() => vi.unstubAllGlobals());

it("相邻增量只能合并同一来源、会话、任务、回合、条目和推理分段", () => {
  const base = { ...envelope, type: "message.delta", payload: { delta: "甲" } } as const;
  const summary = {
    ...base,
    type: "reasoning.delta",
    payload: { delta: "甲", field: "summary" },
  } as const;
  const events: AgentEvent[] = [
    base,
    { ...base, provider: "acp" },
    { ...base, sessionId: "other" },
    { ...base, taskId: "other" },
    { ...base, turnId: "a:b", itemId: "c" },
    { ...base, turnId: "a", itemId: "b:c" },
    { ...base, type: "plan.delta" },
    { ...base, type: "command.output_delta" },
    summary,
    { ...summary, payload: { ...summary.payload, field: "content" } },
    { ...summary, payload: { ...summary.payload, sectionIndex: 0 } },
    { ...summary, payload: { ...summary.payload, sectionIndex: 1 } },
    { ...base, type: "compaction.summary_delta" },
  ];
  for (const left of events) {
    for (const right of events) {
      const buffer = new AgentEventBuffer();
      const next = { ...right, sequence: 2 };
      buffer.push(left);
      buffer.push(next);
      expect(buffer.drain()).toEqual(
        left === right ? [{ ...next, payload: { ...right.payload, delta: "甲甲" } }] : [left, next],
      );
    }
  }
});

it.each([false, true])("任意分帧和暂停边界都保留压缩摘要与回合终态，暂停 %s", (pause) => {
  const events: AgentEvent[] = [
    {
      ...envelope,
      type: "item.started",
      payload: { item: { id: "item", type: "compaction", status: "in_progress" } },
    },
    ...["甲", "🌏", "乙"].map((delta, index) => ({
      ...envelope,
      type: "compaction.summary_delta" as const,
      sequence: index + 2,
      payload: { delta },
    })),
    createTurnCompletedEvent("task-1", 5),
  ];
  for (let boundary = 0; boundary <= events.length; boundary++) {
    let suspended = false;
    let notify: (() => void) | undefined;
    let flush: (() => void) | undefined;
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
      flush = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const store = createTaskStore(identity, createSnapshotResponse("task-1"));
    const target = new TaskEventTarget(store, vi.fn(), vi.fn(), {
      isSuspended: () => suspended,
      subscribe(listener) {
        notify = listener;
        return () => {
          notify = undefined;
        };
      },
    });
    try {
      for (const event of events.slice(0, boundary)) target.apply(event);
      if (pause) {
        suspended = true;
        notify?.();
      } else flush?.();
      const before = store.getState();
      for (const event of events.slice(boundary)) target.apply(event);
      if (pause) expect(store.getState()).toBe(before);
      suspended = false;
      notify?.();
      expect(store.getState().getItem("item", turnId)).toMatchObject({ summary: "甲🌏乙" });
      expect(store.getState().checkpoint?.sequence).toBe(5);
      expect(store.getState().snapshotMetadata?.status).toBe("idle");
    } finally {
      target.dispose();
    }
  }
});

it("旧快照与已提交帧交错时，只回放检查点之后的增量", () => {
  let flush: (() => void) | undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    flush = callback;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const text = "abcdef";
  for (let committed = 1; committed < text.length; committed++) {
    for (let stale = 0; stale < committed; stale++) {
      const harness = createClientHarness();
      const manager = createProjectRuntimeManager(harness.client);
      const store = createTaskStore(identity);
      manager.attachTaskStore(createSnapshotResponse("task-1"), store, vi.fn());
      try {
        for (const [i, delta] of Array.from(text).entries()) {
          harness.emit(createMessageDeltaEvent("task-1", i + 1, delta));
          if (i + 1 === committed) flush?.();
        }
        manager.reconcileTaskSnapshot(createSnapshotResponse("task-1", { sequence: stale }));
        flush?.();
        expect(store.getState().getItem("message-task-1", turnId)).toMatchObject({ text });
        expect(store.getState().checkpoint?.sequence).toBe(text.length);
      } finally {
        manager.dispose();
      }
    }
  }
});

it("详情暂停时恢复快照只推进回放基线，迟到的旧快照不能回滚待提交的内容", async () => {
  vi.useFakeTimers();
  const page = new (class extends EventTarget {
    visibilityState: DocumentVisibilityState = "hidden";
  })();
  const gate = new visibility.DelayedBackgroundSuspension(page, 0);
  vi.spyOn(visibility, "getApplicationDetailViewUpdateGate").mockReturnValue(gate);
  const harness = createClientHarness();
  const manager = createProjectRuntimeManager(harness.client);
  const store = createTaskStore(identity);
  const recovered = createSnapshotResponse("task-1", { sequence: 2, title: "新快照" });
  try {
    manager.attachTaskStore(createSnapshotResponse("task-1"), store, () =>
      Promise.resolve(recovered),
    );
    await vi.advanceTimersByTimeAsync(0);
    const before = store.getState();
    harness.emit({
      ...meta,
      type: "acp.write_access.updated",
      payload: { access: "writable", historyChanged: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    harness.emit(createMessageDeltaEvent("task-1", 2, "旧"));
    manager.reconcileTaskSnapshot(createSnapshotResponse("task-1", { sequence: 1 }));
    harness.emit(createMessageDeltaEvent("task-1", 3, "新"));
    expect(store.getState()).toBe(before);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(store.getState().snapshotMetadata?.title).toBe("新快照");
    expect(store.getState().getItem("message-task-1", turnId)).toMatchObject({ text: "新" });
    expect(store.getState().checkpoint?.sequence).toBe(3);
  } finally {
    manager.dispose();
    gate.dispose();
  }
});

it("暂停缓冲器保留控制事件的顺序，超过任一预算则整批作废", () => {
  const first = createMessageDeltaEvent("task-1", 1, "a");
  const completed = createTurnCompletedEvent("task-1", 2);
  const next = createMessageDeltaEvent("task-1", 3, "b");
  for (const limits of [{ maxBytes: 2 }, { maxEvents: 1 }, { maxEvents: 3 }]) {
    const buffer = new AgentEventBuffer(limits);
    expect(buffer.push(first)).toBe(true);
    const fits = limits.maxEvents === 3;
    expect(buffer.push(completed)).toBe(fits);
    expect(buffer.push(next)).toBe(true);
    expect(buffer.drain()).toEqual(fits ? [first, completed, next] : [next]);
  }
});
