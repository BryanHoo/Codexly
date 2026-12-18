import { describe, expect, it, vi } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

describe("runCli LAN", () => {
  it("starts explicit LAN access without opening a browser", async () => {
    const harness = createHarness();
    await expect(
      runCli(["start", "--", "--lan", "--port", "4567", "--session-ttl", "12h"], harness.options),
    ).resolves.toBe(0);

    expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({
        showCode: true,
        sessionTtl: "12h",
        access: { pairingCode: "fixed-test-pairing-code", sessionTtlMs: 43_200_000 },
      }),
    );
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ host: "0.0.0.0", port: 4567 }),
    );
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ openBrowser: false }),
    );
    expect(harness.dependencies.listLanAccessUrls).toHaveBeenCalledWith(4567);
  });

  it("仅显式授权的 LAN 启动传递项目外文件权限", async () => {
    const harness = createHarness();
    await expect(
      runCli(["start", "--lan", "--allow-external-files"], harness.options),
    ).resolves.toBe(0);
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ allowExternalFiles: true }),
    );
  });

  it("keeps LAN sessions unexpired by default", async () => {
    const harness = createHarness();
    await expect(runCli(["start", "--lan"], harness.options)).resolves.toBe(0);

    expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ access: { pairingCode: "fixed-test-pairing-code" } }),
    );
  });

  it("passes repeatable exact reverse proxy domains without enabling LAN", async () => {
    const harness = createHarness();
    await expect(
      runCli(
        ["start", "--allowed-host", "Code.Example.com", "--allowed-host", "admin.example.com"],
        harness.options,
      ),
    ).resolves.toBe(0);

    expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ allowedHosts: ["code.example.com", "admin.example.com"] }),
    );
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ host: "127.0.0.1", port: 3210 }),
    );
  });

  it("uses a strong custom LAN password without generating or printing a credential", async () => {
    const harness = createHarness();
    const password = "Strong-Lan_Pass9!";
    await expect(
      runCli(
        ["start", "--lan", "--lan-password", password, "--session-ttl", "180d"],
        harness.options,
      ),
    ).resolves.toBe(0);

    expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({
        showCode: false,
        access: { pairingCode: password, sessionTtlMs: 15_552_000_000 },
      }),
    );
    expect(harness.dependencies.generateLanPairingCode).not.toHaveBeenCalled();
  });

  it("loads container settings from environment and lets CLI options override them", async () => {
    vi.stubEnv("CODEXLY_ALLOWED_HOSTS", "Code.Example.com,admin.example.com");
    vi.stubEnv("CODEXLY_LAN_PASSWORD", "Strong-Env_Pass9!");
    vi.stubEnv("CODEXLY_PORT", "4321");
    vi.stubEnv("CODEXLY_SESSION_TTL", "12h");
    vi.stubEnv("CODEXLY_WORKSPACE", "/workspace");
    const harness = createHarness();
    await expect(runCli(["start", "--lan", "--port", "4567"], harness.options)).resolves.toBe(0);

    expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({ host: "0.0.0.0", port: 4567 }),
    );
    expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
      expect.objectContaining({
        access: { pairingCode: "Strong-Env_Pass9!", sessionTtlMs: 43_200_000 },
        allowedHosts: ["code.example.com", "admin.example.com"],
        workspaceRoots: ["/workspace"],
      }),
    );
  });

  it("rejects invalid LAN options before starting runtime resources", async () => {
    for (const args of [
      ["start", "--allow-external-files"],
      ["start", "--lan", "--allow-external-files", "--workspace", "/workspace"],
      ["start", "--session-ttl", "12h"],
      ["start", "--lan-password", "Strong-Lan_Pass9!"],
      ["start", "--lan", "--lan-password", "weak-password"],
      ["start", "--allowed-host", "*.example.com"],
      ["start", "--allowed-host", "https://code.example.com"],
      ["start", "--allowed-host", "code.example.com:443"],
      ["start", "--lan", "--lan"],
      ["start", "--port", "3210", "--port", "3211"],
    ]) {
      const harness = createHarness();
      await expect(runCli(args, harness.options)).resolves.toBe(1);
      expect(harness.dependencies.createStateRepository).not.toHaveBeenCalled();
    }
  });

  it("rejects invalid ports before starting runtime resources", async () => {
    for (const port of ["0", "65536", "1.5", "invalid"]) {
      const harness = createHarness();

      await expect(runCli(["start", "--port", port], harness.options)).resolves.toBe(1);
      expect(harness.dependencies.createStateRepository).not.toHaveBeenCalled();
      expect(harness.stderr.join("")).toContain("--port");
    }
  });
});
