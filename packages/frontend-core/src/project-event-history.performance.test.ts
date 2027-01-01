import { expect, it } from "vitest";
import { ProjectEventHistory } from "./project-event-history.js";

it("测量环形窗口回绕后从不同检查点补读的耗时", () => {
  const capacity = 2048;
  const latest = capacity * 2 + 3;
  const history = new ProjectEventHistory<{ sequence: number }>({
    maxEvents: capacity,
    maxBytes: 4 * 1024 * 1024,
    estimateBytes: () => 512,
  });
  for (let sequence = 1; sequence <= latest; sequence++) history.append({ sequence });
  for (const pending of [0, 1, 8, capacity]) {
    const iterations = 10_000;
    const samples = [];
    for (let round = 0; round < 9; round++) {
      let sum = 0;
      const visit = (event: { sequence: number }) => {
        sum += event.sequence;
      };
      const start = performance.now();
      for (let query = 0; query < iterations; query++)
        history.forEachAfter(latest - pending, visit);
      const elapsed = performance.now() - start;
      expect(sum).toBe((iterations * pending * (2 * latest - pending + 1)) / 2);
      if (round >= 2) samples.push(elapsed);
    }
    console.info({ pending, iterations, medianMs: samples.sort((a, b) => a - b)[3] });
  }
});
