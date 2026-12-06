import { Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { HostOutput } from "./host-output.js";

it("写入已完成时，缺失 drain 事件也能继续发送回合终态", async () => {
  const frames: unknown[] = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      frames.push(JSON.parse(chunk.toString()));
      queueMicrotask(done);
    },
  });
  const emit = output.emit.bind(output);
  vi.spyOn(output, "emit").mockImplementation((event, ...args: unknown[]) =>
    event === "drain" ? false : emit(event, ...args),
  );
  const onFailure = vi.fn();
  const host = new HostOutput(output, onFailure);
  try {
    host.send({ event: { type: "message.delta", payload: { delta: "正文" } } });
    host.send({ event: { type: "turn.completed" } });
    await vi.waitFor(() => {
      expect(frames).toEqual([
        { event: { type: "message.delta", payload: { delta: "正文" } } },
        { event: { type: "turn.completed" } },
      ]);
    });
    expect(onFailure).not.toHaveBeenCalled();
  } finally {
    host.close();
    output.destroy();
  }
});
