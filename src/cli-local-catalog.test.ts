import { expect, it, vi } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

it("本地目录迁移后在创建 Rust 服务前释放仓储，退出时不会重复关闭", async () => {
  const harness = createHarness();
  const controller = new AbortController();
  const run = runCli(["start", "--no-open"], { ...harness.options, signal: controller.signal });
  try {
    await vi.waitFor(() => {
      expect(harness.dependencies.createServer).toHaveBeenCalledOnce();
    });
    expect(harness.databaseClose).toHaveBeenCalledOnce();
    expect(harness.dependencies.createProjectRepository).toHaveBeenCalledWith({
      projection: harness.stateRepository,
    });
  } finally {
    controller.abort();
  }
  await expect(run).resolves.toBe(0);
  expect(harness.databaseClose).toHaveBeenCalledOnce();
});
