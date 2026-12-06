import assert from "node:assert/strict";
import test from "node:test";
import { collectBlocks, compareBlocks } from "../tests/performance/replay-ab.mjs";

test("串行以 A-B-B-A 运行每个独立测量，并从相同构建的测量校准底噪", async () => {
  const order = [];
  const aa = await collectBlocks("A", "A", 2, (target) => {
    order.push(target);
    return { commits: order.length % 4 === 2 ? 6 : 5 };
  });
  assert.deepEqual(order, Array(8).fill("A"));
  order.length = 0;
  const ab = await collectBlocks("A", "B", 2, (target) => {
    order.push(target);
    return { commits: target === "A" ? 5 : 8 };
  });
  assert.deepEqual(order, ["A", "B", "B", "A", "A", "B", "B", "A"]);
  assert.equal(compareBlocks(aa, ab).commits.noise, 0.5);
  assert.equal(compareBlocks(aa, ab).commits.regression, true);
  assert.equal(compareBlocks(aa, aa).commits.regression, false);
  assert.throws(() => compareBlocks(aa, []), /重复测量/);
});
