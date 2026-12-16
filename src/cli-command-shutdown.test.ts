import { describe, expect, it, vi } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

describe("runCli shutdown and help", () => {
  it("uses distinct colors for information, success, warning, and error output", async () => {
    const successHarness = createHarness();
    await expect(runCli(["doctor"], { ...successHarness.options, color: true })).resolves.toBe(0);
    expect(successHarness.stdout.join("")).toContain("\u001B[32m[成功]\u001B[0m");

    const warningHarness = createHarness({
      checkAppUpdate: vi.fn().mockResolvedValue({ status: "check-failed" }),
    });
    await runCli(["start"], { ...warningHarness.options, color: true });
    expect(warningHarness.stderr.join("")).toContain("\u001B[33m[警告]\u001B[0m");

    const errorHarness = createHarness();
    await expect(runCli(["unknown"], { ...errorHarness.options, color: true })).resolves.toBe(1);
    expect(errorHarness.stderr.join("")).toContain("\u001B[31m[错误]\u001B[0m");
  });

  it("closes SQLite without starting Codex when HTTP Server creation fails", async () => {
    const harness = createHarness({
      launchServer: vi.fn(() => Promise.reject(new Error("server startup failed"))),
    });

    await expect(runCli(["start"], harness.options)).resolves.toBe(1);

    expect(harness.databaseClose).toHaveBeenCalledOnce();
    expect(harness.lifecycle).toEqual([
      "projects.create",
      "projects.synchronize",
      "database.close",
    ]);
    expect(harness.stderr.join("")).toContain("server startup failed");
  });

  it("does not hand off if closing the migration worker fails", async () => {
    const harness = createHarness();
    harness.databaseClose.mockRejectedValue(new Error("close failed"));
    await expect(runCli(["start"], harness.options)).resolves.toBe(1);
    expect(harness.databaseClose).toHaveBeenCalledOnce();
    expect(harness.dependencies.launchServer).not.toHaveBeenCalled();
  });

  it("prints complete English help and rejects unknown commands or missing option values", async () => {
    const helpHarness = createHarness();
    const unknownHarness = createHarness();
    const invalidHarness = createHarness();

    await expect(runCli(["--help"], helpHarness.options)).resolves.toBe(0);
    await expect(runCli(["unknown"], unknownHarness.options)).resolves.toBe(1);
    await expect(runCli(["doctor", "--codex-bin"], invalidHarness.options)).resolves.toBe(1);

    const help = helpHarness.stdout.join("");
    expect(help).toContain("Usage: codexly [command] [options]");
    expect(help).toContain("start    Start the ACP-powered Web server and open the browser.");
    expect(help).toContain("doctor   Check Node.js, ACP agents and the local database.");
    expect(help).toContain("version  Print the installed Codexly version.");
    expect(help).toContain("--port <port>");
    expect(help).toContain("--lan");
    expect(help).toContain("--lan-password <password>");
    expect(help).toContain("--allowed-host <domain>");
    expect(help).toContain("--session-ttl <duration>");
    expect(help).not.toContain("--codex-bin <path>");
    expect(help).not.toContain("--codex-home <path>");
    expect(help).toContain("-h, --help");
    expect(help).toContain("Defaults to 3210.");
    expect(help).toContain("Automatically increases the port when it is occupied.");
    expect(help).toContain("Requires --lan.");
    expect(help).toContain("Running codexly without a command is equivalent to codexly start.");
    expect(unknownHarness.stderr.join("")).toContain("未知命令: unknown");
    expect(invalidHarness.stderr.join("")).toContain("未知选项: --codex-bin");
  });

  it("supports conventional global version and command-specific help without starting", async () => {
    const versionHarness = createHarness();
    await expect(runCli(["--version"], versionHarness.options)).resolves.toBe(0);
    expect(versionHarness.stdout.join("")).toBe("Codexly 1.2.3\n");
    const shortVersionHarness = createHarness();
    await expect(runCli(["-V"], shortVersionHarness.options)).resolves.toBe(0);
    expect(shortVersionHarness.stdout.join("")).toBe("Codexly 1.2.3\n");

    for (const [args, usage, option] of [
      [["start", "--help"], "Usage: codexly start [options]", "--port <port>"],
      [["doctor", "-h"], "Usage: codexly doctor [options]", "ACP agents"],
      [["version", "--help"], "Usage: codexly version", "--version"],
    ] as const) {
      const harness = createHarness();
      await expect(runCli(args, harness.options)).resolves.toBe(0);
      expect(harness.stdout.join("")).toContain(usage);
      expect(harness.stdout.join("")).toContain(option);
      expect(harness.stderr).toEqual([]);
    }
  });

  it("rejects extra arguments after global flags", async () => {
    for (const args of [
      ["--help", "unexpected"],
      ["--version", "unexpected"],
      ["--version", "--help"],
    ]) {
      const harness = createHarness();
      await expect(runCli(args, harness.options)).resolves.toBe(1);
      expect(harness.stderr.join("")).toContain(`未知选项: ${args[1] ?? "<empty>"}`);
      expect(harness.stdout).toEqual([]);
    }
  });

  it("rejects the removed --project option", async () => {
    const harness = createHarness();

    await expect(
      runCli(["start", "--project", "/workspace/project"], harness.options),
    ).resolves.toBe(1);
    expect(harness.stderr.join("")).toContain("未知选项: --project");
  });
});
