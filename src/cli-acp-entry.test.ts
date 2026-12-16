import { expect, it, vi } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

it("Rust 服务继承 ACP 启动环境，迁移 Worker 在监听前关闭", async () => {
  vi.stubEnv("ACP_TEST_CONFIG", "/isolated/agent");
  const harness = createHarness();
  const controller = new AbortController();
  const run = runCli(["start", "--no-open"], {
    ...harness.options,
    signal: controller.signal,
  });
  try {
    await vi.waitFor(() => {
      expect(harness.serverListen).toHaveBeenCalledOnce();
    });
    expect(harness.dependencies.createServer).toHaveBeenCalledOnce();
    expect(harness.dependencies.createServer).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          ACP_TEST_CONFIG: "/isolated/agent",
        }) as unknown,
      }),
    );
  } finally {
    controller.abort();
    await run;
    vi.unstubAllEnvs();
  }
  expect(harness.lifecycle.slice(-4)).toEqual([
    "database.close",
    "server.create",
    "server.listen",
    "server.close",
  ]);
});
