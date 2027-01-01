import type { AgentEvent } from "@codexly/protocol";
import { describe, expect, it, vi } from "vitest";
import { CommandOutputBuffer } from "@codexly/client/runtime/command-output-buffer";
import {
  createTaskStore,
  MAX_TASK_COMMAND_OUTPUT_BYTES,
  RETAINED_COMMAND_OUTPUT_MARKER,
} from "@codexly/client/runtime/task-store";
import {
  timestamp,
  runningItemKey,
  createResponse,
  eventEnvelope,
} from "./task-store.test-support.js";

describe("task store output retention", () => {
  it("keeps a stable command output head and tail with exact omission counts", () => {
    const output = "head-1\nhead-2\nmiddle\ntail-1\ntail-2";
    const retained = "head-1\nhead-2\ntail-1\ntail-2";
    const buffer = new CommandOutputBuffer(
      undefined,
      { bytes: 0, lines: 0 },
      {
        maxBytes: 1_000,
        maxLines: 4,
      },
    );

    buffer.append(output);

    expect(buffer.materialize()).toBe(retained);
    expect(buffer.getView().outputOmitted).toEqual({
      bytes:
        new TextEncoder().encode(output).byteLength - new TextEncoder().encode(retained).byteLength,
      lines: 1,
    });
  });

  it("stores item identifiers reused by another turn independently", () => {
    const duplicateItemResponse = createResponse({
      turns: [
        {
          completedAt: timestamp,
          error: null,
          id: "turn-first",
          items: [{ id: "shared-item", role: "assistant", text: "一", type: "message" }],
          startedAt: timestamp,
          status: "completed",
        },
        {
          completedAt: timestamp,
          error: null,
          id: "turn-second",
          items: [{ id: "shared-item", role: "assistant", text: "二", type: "message" }],
          startedAt: timestamp,
          status: "completed",
        },
      ],
    });

    const store = createTaskStore(
      { projectId: "project-1", taskId: "task-1" },
      duplicateItemResponse,
    );

    expect(
      store
        .getState()
        .reconstructSnapshot()
        ?.turns.map((turn) => ({
          id: turn.id,
          items: turn.items.map((item) => ({
            id: item.id,
            text: item.type === "message" ? item.text : "",
          })),
        })),
    ).toEqual([
      { id: "turn-first", items: [{ id: "shared-item", text: "一" }] },
      { id: "turn-second", items: [{ id: "shared-item", text: "二" }] },
    ]);
  });

  it("creates delta items and keeps command output UTF-8 safe within both bounds", () => {
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    const oversizedOutput = `${"一".repeat(400_000)}\n${"line\n".repeat(10_001)}`;

    store.getState().applyEvents([
      {
        ...eventEnvelope(11),
        itemId: "reasoning-new",
        payload: { delta: "摘要", field: "summary" },
        turnId: "turn-running",
        type: "reasoning.delta",
      },
      {
        ...eventEnvelope(12),
        itemId: "command-new",
        payload: { delta: oversizedOutput },
        turnId: "turn-running",
        type: "command.output_delta",
      },
    ]);

    const state = store.getState();
    const commandItem = state.getItem("command-new", "turn-running");
    expect(state.getItem("reasoning-new", "turn-running")).toMatchObject({ summary: "摘要" });
    expect(commandItem).toMatchObject({ type: "command" });
    if (commandItem?.type !== "command") {
      throw new Error("Expected normalized command item");
    }
    expect(new TextEncoder().encode(commandItem.output ?? "").byteLength).toBeLessThanOrEqual(
      1_048_576,
    );
    expect(commandItem.output).not.toContain("�");
    expect(commandItem.output?.startsWith("一")).toBe(true);
    expect(commandItem.output?.endsWith("line\n")).toBe(true);
    expect((commandItem.output?.match(/\n/g) ?? []).length).toBeLessThanOrEqual(9_999);
    expect(commandItem.outputOmitted).toEqual({
      bytes:
        new TextEncoder().encode(oversizedOutput).byteLength -
        new TextEncoder().encode(commandItem.output ?? "").byteLength,
      lines:
        (oversizedOutput.match(/\n/g) ?? []).length -
        (commandItem.output?.match(/\n/g) ?? []).length,
    });
  });

  it("每次超出任务预算都按最后写入顺序淘汰，恢复输出时累计省略量", () => {
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    const block = "x".repeat(999_999) + "\n";
    const written = new Map<number, number>();
    const live = new Set<number>();
    let sequence = 10;
    // 每条约 1 MB。触碰旧命令改变淘汰顺序，随后恢复已淘汰命令并再次触发淘汰。
    for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 0, 8, 2, 1, 9, 10, 11, 12, 13, 14, 15, 1]) {
      const delta = live.has(index) ? "甲" : block;
      const previous = written.get(index) ?? 0;
      written.set(index, previous + (delta === block ? block.length : 3));
      live.delete(index);
      live.add(index);
      if (live.size > 8) {
        const oldest = live.values().next().value;
        if (oldest === undefined) throw new Error("缺少应淘汰的命令");
        live.delete(oldest);
      }
      store.getState().applyEvents([
        {
          ...eventEnvelope(++sequence),
          type: "command.output_delta",
          turnId: "turn-running",
          itemId: String(index),
          payload: { delta },
        },
      ]);

      // 补读历史不能重排当前命令的访问次序。
      if (index === 0 && previous > 0)
        store.getState().prependHistory(createResponse({ turns: [] }));
      const state = store.getState();
      expect(state.commandOutputBytes).toBeLessThanOrEqual(MAX_TASK_COMMAND_OUTPUT_BYTES);
      let total = 0;
      for (const [id, bytes] of written) {
        const item = state.itemStoresByKey.get(runningItemKey(String(id)));
        const output = item?.readCommandOutput();
        if (!output || !item) throw new Error("缺少命令输出");
        total += output.outputBytes;
        if (live.has(id)) {
          expect(item.peek()).not.toHaveProperty("output");
          expect(output.outputOmitted.bytes + output.outputBytes).toBe(bytes);
        } else {
          expect(item.read()).toMatchObject({
            output: RETAINED_COMMAND_OUTPUT_MARKER,
            outputOmitted: { bytes },
          });
        }
      }
      expect(total).toBe(state.commandOutputBytes);
    }
  });

  it("only scans and encodes the appended command output chunk", () => {
    const untouchedOutput = `untouched-${"x".repeat(1_000)}`;
    const store = createTaskStore(
      { projectId: "project-1", taskId: "task-1" },
      createResponse({
        turns: [
          {
            completedAt: null,
            error: null,
            id: "turn-running",
            items: [
              {
                command: "active",
                cwd: "/workspace",
                id: "command-active",
                output: "active",
                outputOmitted: { bytes: 0, lines: 0 },
                status: "running",
                type: "command",
              },
              {
                command: "untouched",
                cwd: "/workspace",
                id: "command-untouched",
                output: untouchedOutput,
                outputOmitted: { bytes: 0, lines: 0 },
                status: "completed",
                type: "command",
              },
            ],
            startedAt: timestamp,
            status: "running",
          },
        ],
      }),
    );
    const encodeSpy = vi.spyOn(TextEncoder.prototype, "encode");
    const activeItemStore = store.getState().itemStoresByKey.get(runningItemKey("command-active"));
    if (activeItemStore === undefined) {
      throw new Error("Expected active command item store");
    }
    const readSpy = vi.spyOn(activeItemStore, "read");
    const previousCommandAccess = store.getState().commandOutputAccessByItemKey;
    const previousCommandBytes = store.getState().commandOutputBytesByItemKey;
    const retainedBytesBefore = store.getState().retainedBytes;

    store.getState().applyEvents([
      {
        ...eventEnvelope(11),
        itemId: "command-active",
        payload: { delta: "-delta" },
        turnId: "turn-running",
        type: "command.output_delta",
      },
    ]);

    try {
      expect(encodeSpy.mock.calls.map(([value]) => value)).toEqual(["-delta"]);
      expect(readSpy).not.toHaveBeenCalled();
      expect(store.getState().commandOutputAccessByItemKey).toBe(previousCommandAccess);
      expect(store.getState().commandOutputBytesByItemKey).toBe(previousCommandBytes);
      expect(store.getState().retainedBytes).toBe(retainedBytesBefore + 6);
      expect(store.getState().getItem("command-active", "turn-running")).toMatchObject({
        output: "active-delta",
      });
    } finally {
      encodeSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it("uses terminal entities as authoritative while preserving confirmed errors", () => {
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" }, createResponse());
    const events: AgentEvent[] = [
      {
        ...eventEnvelope(11),
        payload: { message: "上游服务不可用", willRetry: false },
        turnId: "turn-running",
        type: "provider.error",
      },
      {
        ...eventEnvelope(12),
        itemId: "message-running",
        payload: {
          item: {
            id: "message-running",
            role: "assistant",
            text: "Item 权威终态",
            type: "message",
          },
        },
        turnId: "turn-running",
        type: "item.completed",
      },
      {
        ...eventEnvelope(13),
        payload: {
          turn: {
            completedAt: "2026-07-28T00:00:02.000Z",
            error: null,
            id: "turn-running",
            items: [
              {
                id: "message-running",
                role: "assistant",
                text: "Turn 权威终态",
                type: "message",
              },
            ],
            startedAt: timestamp,
            status: "failed",
          },
        },
        turnId: "turn-running",
        type: "turn.completed",
      },
    ];

    store.getState().applyEvents(events);
    const snapshot = store.getState().reconstructSnapshot();

    expect(snapshot?.status).toBe("failed");
    expect(snapshot?.turns[1]).toMatchObject({
      error: "上游服务不可用",
      items: [{ text: "Turn 权威终态" }],
      status: "failed",
    });
  });
});
