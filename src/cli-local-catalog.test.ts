import { expect, it } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

it("本地目录迁移后在创建 Rust 服务前释放仓储，退出时不会重复关闭", async () => {
  const harness = createHarness();
  await expect(runCli(["start", "--no-open"], harness.options)).resolves.toBe(0);
  expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
  expect(harness.databaseClose).toHaveBeenCalledOnce();
  expect(harness.dependencies.createProjectRepository).toHaveBeenCalledWith({
    projection: harness.stateRepository,
  });
});
