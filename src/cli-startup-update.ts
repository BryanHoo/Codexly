import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";

import { createAppUpdateService } from "./app-update.js";
import type { AppUpdateProgress } from "@codexly/protocol";

export const STARTUP_UPDATE_APPLIED_ENV = "CODEXLY_STARTUP_UPDATE_APPLIED";

declare const CODEXLY_RELEASE_BUILD: boolean;

export type StartupAppUpdateCheck = Readonly<{
  latestVersion: string | null;
  status: "available" | "check-failed" | "current";
}>;

export function createStartupAppUpdateOperations(appVersion: string): {
  check: () => Promise<StartupAppUpdateCheck>;
  install: (version: string, onProgress?: (progress: AppUpdateProgress) => void) => Promise<void>;
} {
  const service = createAppUpdateService({ appVersion });
  return {
    check: async () => {
      // 发布工作流在打包时写入标记，工作区源码和本地构建直接启动。
      if (typeof CODEXLY_RELEASE_BUILD === "undefined" || !CODEXLY_RELEASE_BUILD) {
        return { latestVersion: null, status: "current" };
      }
      const info = await service.read();
      return {
        latestVersion: info.latestVersion,
        status:
          info.status === "available"
            ? "available"
            : info.status === "check-failed"
              ? "check-failed"
              : "current",
      };
    },
    install: async (version, onProgress) => {
      await service.install(version, onProgress);
    },
  };
}

export function formatTerminalAppUpdateProgress(progress: AppUpdateProgress): string {
  const labels: Record<AppUpdateProgress["phase"], string> = {
    "backing-up": "正在备份当前版本",
    checking: "正在确认最新版本",
    completed: "更新安装完成",
    downloading: "正在下载更新包",
    installing: "正在安装新版本",
    "rolling-back": "安装失败，正在恢复原版本",
  };
  const filled = Math.round(progress.percent / 5);
  const bar = `${"█".repeat(filled)}${"░".repeat(20 - filled)}`;
  return `[${bar}] ${String(progress.percent)}% ${labels[progress.phase]}`;
}

export async function confirmTerminalAppUpdate(
  currentVersion: string,
  latestVersion: string,
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(
      `发现 Codexly 新版本 ${latestVersion}（当前 ${currentVersion}），是否更新后启动？[y/N] `,
    );
    const normalizedAnswer = answer.trim().toLocaleLowerCase();
    return normalizedAnswer === "y" || normalizedAnswer === "yes";
  } finally {
    terminal.close();
  }
}

export async function restartCliAfterUpdate(args: readonly string[]): Promise<number> {
  const cliEntry = process.argv[1];
  if (cliEntry === undefined) throw new Error("无法确定 Codexly CLI 入口");

  // 更新后也要替换当前映像，否则旧 CLI 会在新服务的整个生命周期里等待。
  const env = { ...process.env, [STARTUP_UPDATE_APPLIED_ENV]: "1" };
  if (process.platform !== "win32" && process.execve)
    process.execve(process.execPath, [process.execPath, cliEntry, ...args], env);
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env,
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal !== null) {
        reject(new Error(`更新后的 Codexly 启动进程被信号 ${signal} 终止`));
        return;
      }
      resolve(code ?? 1);
    });
  });
}
