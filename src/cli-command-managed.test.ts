import { describe, expect, it, vi } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";
import { createConfig, writePrivateJson } from "./autostart/config.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("CLI managed startup", () => {
  it.each([false, true])(
    "passes the frozen settings and control state to Rust (LAN=%s)",
    async (lan) => {
      const root = await mkdtemp(join(tmpdir(), "managed-start-"));
      const path = join(root, "config.json");
      const config = createConfig(
        { lan, port: 4321 },
        {
          node: process.execPath,
          cli: join(root, "cli.js"),
          home: root,
          cwd: root,
          environment: { PATH: "/frozen/bin" },
        },
      );
      const f = createHarness();
      try {
        await writePrivateJson(path, config);
        await expect(runCli(["autostart", "run", "--config", path], f.options)).resolves.toBe(0);
        expect(vi.mocked(f.dependencies.launchServer).mock.calls[0]?.[0]).toMatchObject({
          host: lan ? "0.0.0.0" : "127.0.0.1",
          port: 4321,
          openBrowser: false,
          showCode: false,
          environment: { PATH: "/frozen/bin" },
          managed: { root, state: { phase: "starting", lan } },
        });
        expect(f.dependencies.checkAppUpdate).not.toHaveBeenCalled();
        expect(f.dependencies.diagnoseStorage).not.toHaveBeenCalled();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it("supports autostart help without starting a server", async () => {
    const f = createHarness();
    await expect(runCli(["autostart", "--help"], f.options)).resolves.toBe(0);
    expect(f.stdout.join("")).toContain("credentials");
  });
});
