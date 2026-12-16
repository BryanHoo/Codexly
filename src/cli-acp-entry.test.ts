import { expect, it, vi } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

it("Rust 服务继承 ACP 启动环境，迁移 Worker 在监听前关闭", async () => {
  vi.stubEnv("ACP_TEST_CONFIG", "/isolated/agent");
  const harness = createHarness();
  await expect(runCli(["start", "--no-open"], harness.options)).resolves.toBe(0);
  expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
  expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
    expect.objectContaining({
      environment: expect.objectContaining({
        ACP_TEST_CONFIG: "/isolated/agent",
      }) as unknown,
    }),
  );
  expect(harness.lifecycle.slice(-2)).toEqual(["database.close", "server.launch"]);
});
