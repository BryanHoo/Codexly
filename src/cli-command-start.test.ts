import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAppUpdateService } from "./app-update.js";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

describe("runCli startup", () => {
  it("starts Web and runs diagnostics with a malformed legacy proxy file", async () => {
    const appDataDirectory = await mkdtemp(join(tmpdir(), "codexly-legacy-network-"));
    const harness = createHarness({ appDataDirectory });
    try {
      await writeFile(join(appDataDirectory, "network-proxy.json"), "{invalid");
      await expect(runCli(["doctor"], harness.options)).resolves.toBe(0);
      await expect(runCli(["start", "--no-open"], harness.options)).resolves.toBe(0);
      expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    } finally {
      await rm(appDataDirectory, { recursive: true, force: true });
    }
  });

  it("serves Web with the ACP runtime", async () => {
    const harness = createHarness();
    await expect(runCli(["start", "--no-open"], harness.options)).resolves.toBe(0);
    expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    const appInfo = await createAppUpdateService({
      appVersion: harness.dependencies.appVersion,
    }).read();
    expect(appInfo).toMatchObject({ appVersion: "1.2.3", status: "check-failed" });
    expect(appInfo).not.toHaveProperty("codexVersion");
    expect(appInfo).not.toHaveProperty("claudeVersion");
    expect(vi.mocked(harness.dependencies.launchServer).mock.calls[0]?.[0]).not.toHaveProperty(
      "provider",
    );
  });
  it("prints the Codexly version", async () => {
    const harness = createHarness();

    await expect(runCli(["version"], harness.options)).resolves.toBe(0);
    expect(harness.stdout.join("")).toBe("Codexly 1.2.3\n");
    expect(harness.stderr).toEqual([]);
  });

  it("checks Node.js, both ACP agents and SQLite diagnostics in doctor", async () => {
    const harness = createHarness();

    await expect(runCli(["doctor"], harness.options)).resolves.toBe(0);
    expect(harness.dependencies.inspectAcpAgents).toHaveBeenCalledWith(process.env);
    expect(harness.stdout.join("")).toContain("[成功] Node.js 24.19.0");
    expect(harness.stdout.join("")).toContain("[成功] ACP codex 协议 v1 (codex-acp)");
    expect(harness.stdout.join("")).toContain("[成功] ACP claude 协议 v1 (claude-acp)");
    expect(harness.dependencies.diagnoseStorage).toHaveBeenCalledWith(join(homedir(), ".codexly"));
    expect(harness.stdout.join("")).toContain("[成功] SQLite 可写");
    expect(harness.stdout.join("")).toContain("[成功] SQLite migration 35");
    expect(harness.stdout.join("")).toContain("[成功] SQLite integrity_check ok");
    expect(harness.stdout.join("")).toContain("[成功] SQLite journal_mode wal");
  });

  it("reports configuration failures before opening SQLite", async () => {
    const harness = createHarness({
      inspectAcpAgents: vi.fn(() =>
        Promise.reject(new Error("configLoad /home/config.toml:3:5 TOML parse error")),
      ),
    });
    await expect(runCli(["doctor"], harness.options)).resolves.toBe(1);
    expect(harness.stderr.join("")).toContain("configLoad /home/config.toml:3:5");
    expect(harness.dependencies.diagnoseStorage).not.toHaveBeenCalled();
  });

  it("returns a non-zero code when doctor finds an unsupported Node.js", async () => {
    const harness = createHarness({ nodeVersion: "22.14.0" });

    await expect(runCli(["doctor"], harness.options)).resolves.toBe(1);
    expect(harness.stderr.join("")).toContain("需要 Node.js 24.0.0 或更高版本");
  });

  it("reports native SQLite diagnostic failures", async () => {
    const harness = createHarness();
    vi.mocked(harness.dependencies.diagnoseStorage).mockRejectedValue(
      new Error("integrity unavailable"),
    );

    await expect(runCli(["doctor"], harness.options)).resolves.toBe(1);

    expect(harness.stderr.join("")).toContain("integrity unavailable");
  });

  it("hands off storage paths to Rust without opening a CLI repository", async () => {
    const harness = createHarness();
    await expect(runCli(["start"], harness.options)).resolves.toBe(0);
    expect(harness.dependencies.diagnoseStorage).not.toHaveBeenCalled();
    const [serverOptions] = vi.mocked(harness.dependencies.launchServer).mock.calls[0] ?? [];
    expect(serverOptions).toMatchObject({
      applicationDirectory: join(homedir(), ".codexly"),
      staticRoot: "/package/dist/web",
      standaloneCwd: homedir(),
    });
    expect(serverOptions?.legacyDirectories).toContain(join(homedir(), ".codex", "codexly"));
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ host: "127.0.0.1", port: 3210 }),
    );
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ openBrowser: true }),
    );
  });

  it("passes configured workspace roots to the server", async () => {
    const harness = createHarness();
    await expect(
      runCli(
        ["start", "--workspace", "/workspace/apps", "--workspace", "/workspace/libs"],
        harness.options,
      ),
    ).resolves.toBe(0);

    expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    const [serverOptions] = vi.mocked(harness.dependencies.launchServer).mock.calls[0] ?? [];
    expect(serverOptions?.workspaceRoots).toEqual(["/workspace/apps", "/workspace/libs"]);
  });

  it("rejects a diagnostic report with reduced durability", async () => {
    const harness = createHarness();
    const report = await harness.dependencies.diagnoseStorage("fixture");
    vi.mocked(harness.dependencies.diagnoseStorage).mockResolvedValue({
      ...report,
      synchronous: "normal",
    });
    await expect(runCli(["doctor"], harness.options)).resolves.toBe(1);
    expect(harness.stderr.join("")).toContain("PRAGMA");
  });

  it("defaults to start when no command is provided", async () => {
    const harness = createHarness();
    await expect(runCli([], harness.options)).resolves.toBe(0);

    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ host: "127.0.0.1", port: 3210 }),
    );
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ openBrowser: true }),
    );
  });
});
