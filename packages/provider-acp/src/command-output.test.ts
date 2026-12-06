import { expect, test, vi } from "vitest";
import { AcpEventProjection } from "./event-projection.js";
import { AcpCommandOutputHub } from "./command-output.js";

test("命令增量绕过回合事件，按任务作用域补齐与续读", async () => {
  const hub = new AcpCommandOutputHub();
  const emit = vi.fn();
  const projection = new AcpEventProjection("task", "turn", emit);
  projection.commandOutput = hub.forTask("project", "task");
  projection.update({
    sessionUpdate: "tool_call",
    kind: "execute",
    title: "example",
    toolCallId: "cmd",
    status: "in_progress",
    _meta: { "codexly.dev/commandOutput": true },
  });
  const tool = projection.snapshot().items[0];
  if (tool?.type !== "tool" || !tool.liveOutputId) throw new Error("没有输出标识");
  const outputId = tool.liveOutputId;
  const read = (cursor: number, signal = new AbortController().signal) =>
    hub.read("project", "task", outputId, cursor, signal);
  const push = (text: string) =>
    projection.ingest({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd",
      _meta: { "codexly.dev/commandOutputDelta": text },
    });
  const count = emit.mock.calls.length;
  await push("第一段🌱\n");
  expect(emit.mock.calls).toHaveLength(count);
  const first = await read(0);
  expect(first).toEqual({ text: "第一段🌱\n", cursor: 6, done: false });
  const pending = read(6);
  await push("第二段");
  expect(await pending).toEqual({ text: "第二段", cursor: 9, done: false });
  await expect(
    hub.read("project", "other", tool.liveOutputId, 0, new AbortController().signal),
  ).resolves.toBeUndefined();
  const request = new AbortController();
  const cancelled = read(9, request.signal);
  request.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  projection.finish("cancelled");
  expect(await read(9)).toEqual({ text: "", cursor: 9, done: true });
  expect(JSON.stringify(emit.mock.calls)).not.toContain("第二段");
  expect(projection.snapshot().items[0]).toMatchObject({ output: "…", status: "interrupted" });
  hub.release("project", "task");
  await expect(read(0)).resolves.toBeUndefined();
});
