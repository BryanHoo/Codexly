import { rm } from "node:fs/promises";
import { afterEach, beforeEach, vi } from "vitest";
import type { CliDependencies, RunCliOptions } from "./cli-command.js";
import { STARTUP_UPDATE_APPLIED_ENV } from "./cli-startup-update.js";

// 集中维护拆分测试共享的样本、mock 与生命周期钩子。
export const temporaryDirectories: string[] = [];

beforeEach(() => {
  // CLI 测试默认模拟首次启动，不能继承调用测试进程时残留的重启标记。
  vi.stubEnv(STARTUP_UPDATE_APPLIED_ENV, "0");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

type CliHarness = Readonly<{
  dependencies: CliDependencies;
  options: RunCliOptions;
  stderr: string[];
  stdout: string[];
}>;

export function createHarness(overrides: Partial<CliDependencies> = {}): CliHarness {
  const dependencies: CliDependencies = {
    appVersion: "1.2.3",
    inspectAcpAgents: vi.fn(() =>
      Promise.resolve([
        { engine: "codex" as const, name: "codex-acp", protocolVersion: 1 },
        { engine: "claude" as const, name: "claude-acp", protocolVersion: 1 },
      ]),
    ),
    checkAppUpdate: vi.fn(() =>
      Promise.resolve({ latestVersion: "1.2.3", status: "current" as const }),
    ),
    confirmAppUpdate: vi.fn(() => Promise.resolve(false)),
    diagnoseStorage: vi.fn(() =>
      Promise.resolve({
        busyTimeout: 5_000,
        foreignKeys: true,
        integrityCheck: "ok",
        journalMode: "wal",
        migrationVersion: 35,
        synchronous: "full",
        writable: true,
      }),
    ),
    generateLanPairingCode: vi.fn(() => "fixed-test-pairing-code"),
    listLanAccessUrls: vi.fn((port: number) => [`http://192.168.1.20:${String(port)}`]),
    launchServer: vi.fn(() => Promise.resolve()),
    nodeVersion: "24.19.0",
    installAppUpdate: vi.fn(() => Promise.resolve()),
    restartAfterUpdate: vi.fn(() => Promise.resolve(0)),
    webRoot: "/package/dist/web",
    ...overrides,
  };
  const stderr: string[] = [];
  const stdout: string[] = [];

  return {
    dependencies,
    options: {
      dependencies,
      stderr: (message: string) => {
        stderr.push(message);
      },
      stdout: (message: string) => {
        stdout.push(message);
      },
    },
    stderr,
    stdout,
  };
}
