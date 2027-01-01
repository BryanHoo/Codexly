import { describe, expect, it, vi } from "vitest";

import { CommandOutputBuffer } from "./command-output-buffer.js";
import { ProjectEventHistory } from "./project-event-history.js";
import { searchFiles } from "./search-files.js";

describe("shared frontend hot paths", () => {
  it("retains UTF-8 command output with stable cached views", () => {
    const buffer = new CommandOutputBuffer(
      undefined,
      { bytes: 0, lines: 0 },
      {
        maxBytes: 12,
        maxLines: 3,
      },
    );
    buffer.append("甲\n乙\n丙\n丁");
    const view = buffer.getView();
    expect(buffer.getView().chunks).toBe(view.chunks);
    expect(buffer.materialize()).not.toContain("�");
    expect(view.outputOmitted.bytes).toBeGreaterThan(0);
    buffer.replace("重置", { bytes: 1, lines: 0 });
    expect(buffer.materialize()).toBe("重置");
  });

  it("evicts project history by count and byte budget while tracking the replay floor", () => {
    const history = new ProjectEventHistory<{ sequence: number; text: string }>({
      maxBytes: 4,
      maxEvents: 2,
      estimateBytes: (event) => event.text.length,
    });
    history.append({ sequence: 1, text: "aa" });
    history.append({ sequence: 2, text: "bb" });
    history.append({ sequence: 3, text: "cc" });
    expect(history.floorSequence).toBe(1);
    history.append({ sequence: 4, text: "oversized" });
    expect(history.floorSequence).toBe(4);
    const retained: number[] = [];
    history.forEachAfter(0, (event) => retained.push(event.sequence));
    expect(retained).toEqual([]);
  });

  it("bounds file search concurrency and retains successful roots after a failure", async () => {
    let active = 0;
    let peak = 0;
    const search = vi.fn(async (projectId: string) => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await Promise.resolve();
        if (projectId === "a") throw new Error("failed");
        return {
          data: [{ name: "file.ts", path: "file.ts", rootId: projectId, rootPath: projectId }],
        };
      } finally {
        active -= 1;
      }
    });
    const projects = ["a", "b", "c"].map((id) => ({
      id,
      name: id,
      roots: [{ id, path: id }],
    }));
    const result = await searchFiles(projects, "file", new AbortController().signal, (projectId) =>
      search(projectId),
    );
    expect(result.files).toHaveLength(2);
    expect(result.failedRoots).toEqual(["a: a"]);
    expect(search).toHaveBeenCalledTimes(3);
    expect(peak).toBe(2);
  });
});

it("环形回放与逐条过滤一致，包括回绕、权限空洞、乱序输入和预算重置", () => {
  interface Event {
    sequence: number;
    bytes: number;
  }
  for (const maxEvents of [0, 1, 3, 5]) {
    for (const maxBytes of [0, 3, 8]) {
      const history = new ProjectEventHistory<Event>({
        maxEvents,
        maxBytes,
        estimateBytes: (e) => e.bytes,
      });
      for (const sequences of [
        [1, 2, 4, 5, 8, 10, 11, 12],
        [2, 2, 5, 3, 1, 8],
        [1, 2, 3, 4, 5, 6, 7, 8, 9],
      ]) {
        history.reset(0);
        const model: Event[] = [];
        let floor = 0;
        for (const [index, sequence] of sequences.entries()) {
          const event = { sequence, bytes: index === 5 ? 9 : index % 3 };
          model.push(event);
          history.append(event);
          while (
            model.length > maxEvents ||
            model.reduce((sum, entry) => sum + entry.bytes, 0) > maxBytes
          ) {
            const removed = model.shift();
            if (!removed) throw new Error("空窗口无法继续淘汰");
            floor = removed.sequence;
          }
          expect(history.floorSequence).toBe(floor);
          for (let checkpoint = -1; checkpoint <= 13; checkpoint++) {
            const replay: Event[] = [];
            history.forEachAfter(checkpoint, (entry) => replay.push(entry));
            expect(replay).toEqual(model.filter((entry) => entry.sequence > checkpoint));
          }
        }
      }
    }
  }
});

it("按任意码点切分命令输出后，保留的首尾、UTF-8 字节和换行数均不变", () => {
  const encoder = new TextEncoder();
  const text = "a\n甲\n\uFEFF🌏\nend";
  const points = Array.from(text);
  const prior = { bytes: 9, lines: 2 };
  for (const maxBytes of [0, 3, 8, 13, 32]) {
    for (const maxLines of [2, 3, 4, 8, 1]) {
      const limits = { maxBytes, maxLines };
      const whole = new CommandOutputBuffer(text, prior, limits);
      for (let cut = 0; cut <= points.length; cut++) {
        const buffer = new CommandOutputBuffer(points.slice(0, cut).join(""), prior, limits);
        buffer.append(points.slice(cut).join(""));
        const { outputBytes, outputLines, outputOmitted } = buffer.getView();
        const retained = buffer.materialize();
        expect(retained).toBe(whole.materialize());
        expect(outputBytes).toBe(encoder.encode(retained).length);
        expect(outputBytes).toBeLessThanOrEqual(maxBytes);
        expect(outputLines).toBe(retained.split("\n").length - 1);
        expect(outputLines).toBeLessThan(maxLines);
        expect(outputOmitted.bytes + outputBytes).toBe(prior.bytes + encoder.encode(text).length);
        expect(outputOmitted.lines + outputLines).toBe(prior.lines + text.split("\n").length - 1);
      }
    }
  }
});
