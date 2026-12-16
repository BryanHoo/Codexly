import { binary } from "../rust-web-server.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConfig, getAutostartPaths, writePrivateJson } from "./config.js";
import { queryRuntime, readRuntimeState, runManaged, stopManaged } from "./runtime.js";
import { createLog, readLogTail } from "./log.js";
import { waitForAbort } from "../cli-shutdown.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codexly-service-"));
  roots.push(root);
  const paths = getAutostartPaths("linux", root, {});
  const config = createConfig(
    { lan: true },
    { node: process.execPath, cli: "/cli", home: root, cwd: root, environment: {} },
  );
  return { paths, config };
}
describe("managed Web runtime", () => {
  it("supports authenticated cancellation while migration is in progress", async () => {
    const { config, paths } = await fixture();
    const run = runManaged(config, paths, async (context) => {
      expect(context.options.noOpen).toBe(true);
      await waitForAbort(context.signal);
      return 0;
    });
    try {
      await vi.waitFor(async () => {
        expect(await queryRuntime(paths)).toMatchObject({ phase: "starting", lan: true });
      });
      const state: unknown = JSON.parse(await readFile(paths.state, "utf8"));
      expect(await queryRuntime(paths, "wrong-token")).toBeUndefined();
      expect(JSON.stringify(state)).not.toContain(config.start.lanPassword);
    } finally {
      await stopManaged(paths);
      await run;
    }
    expect(await queryRuntime(paths)).toBeUndefined();
  });
  it.each([false, true])(
    "hands authenticated control to the native server until shutdown (native entry=%s)",
    async (native) => {
      const { config, paths } = await fixture();
      const home = config.home;
      config.start.port = 43120;
      config.cli = join(process.cwd(), "dist", "cli.js");
      await writePrivateJson(paths.config, config);
      const child = spawn(
        native ? binary : process.execPath,
        [
          ...(native ? ["--autostart", process.execPath] : []),
          config.cli,
          "autostart",
          "run",
          "--config",
          paths.config,
        ],
        {
          env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: home },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const exit = once(child, "exit");
      let output = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
      try {
        await vi.waitFor(
          async () => {
            const runtime = await queryRuntime(paths);
            const failure = runtime ? undefined : (await readRuntimeState(paths))?.error;
            expect(runtime, failure ?? output).toMatchObject({ phase: "ready", lan: true });
          },
          { timeout: 15000 },
        );
        const state = await queryRuntime(paths);
        expect(state).not.toHaveProperty("token");
        expect(state).not.toHaveProperty("controlPort");
        if (!native && process.platform === "win32") {
          expect(await exit).toEqual([0, null]);
          expect(state?.pid).not.toBe(child.pid);
          expect(await queryRuntime(paths)).toMatchObject({ phase: "ready", pid: state?.pid });
        } else expect(state?.pid).toBe(child.pid);
        expect(await queryRuntime(paths, "wrong-token")).toBeUndefined();
        const url = `http://127.0.0.1:${String(state?.port)}`;
        expect(await (await fetch(url + "/v1/access")).json()).toMatchObject({
          mode: "lan",
          authenticated: false,
        });
        await stopManaged(paths);
        expect(await exit).toEqual([0, null]);
        expect(await readRuntimeState(paths)).toMatchObject({ phase: "stopped" });
        const log = await readLogTail(paths.log);
        expect(log).toContain("web_app_stopped");
        expect(output + log + (await readFile(paths.state, "utf8"))).not.toContain(
          config.start.lanPassword,
        );
      } finally {
        await stopManaged(paths);
        child.kill();
        await exit;
      }
    },
  );
  it("records startup failure without leaking LAN secrets", async () => {
    const { config, paths } = await fixture();
    await expect(
      runManaged(config, paths, () =>
        Promise.reject(new Error(`failed ${String(config.start.lanPassword)}`)),
      ),
    ).resolves.toBe(1);
    expect(await readFile(paths.state, "utf8")).toContain("failed");
    expect(await readFile(paths.state, "utf8")).not.toContain(config.start.lanPassword);
    expect(await readLogTail(paths.log)).toContain("[REDACTED]");
  });
  it("bounds and rotates logs while redacting credentials", async () => {
    const { paths } = await fixture();
    const log = await createLog(paths.log, "Secret-Lan_123456", 1024);
    log.write("Secret-Lan_123456");
    await log.flush();
    expect(await readLogTail(paths.log)).not.toContain("Secret-Lan_123456");
    for (let i = 0; i < 30; i++) {
      log.write("x".repeat(100));
      await log.flush();
    }
    expect(Buffer.byteLength(await readLogTail(paths.log))).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(await readFile(`${paths.log}.1`, "utf8"))).toBeLessThanOrEqual(1024);
  });
});
