import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, openSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binary, serverConfig, type WebOptions } from "./rust-web-server.js";
import type { ManagedStartContext } from "./autostart/runtime.js";

export interface LaunchOptions extends WebOptions {
  applicationDirectory: string;
  environment: NodeJS.ProcessEnv;
  host: string;
  port: number;
  openBrowser: boolean;
  color: boolean;
  lanUrls: readonly string[];
  sessionTtl?: string;
  showCode: boolean;
  managed?: ManagedStartContext["runtime"];
}

export async function launchServer(input: LaunchOptions): Promise<void> {
  const {
    environment,
    applicationDirectory,
    host,
    port,
    openBrowser,
    color,
    lanUrls,
    sessionTtl,
    showCode,
    managed,
    ...options
  } = input;
  const config = serverConfig(options, applicationDirectory);
  const cli = { openBrowser, color, lanUrls, sessionTtl, showCode, managed };
  const data = Buffer.from(JSON.stringify({ ...config, host, port, cli }) + "\n");
  // 计划任务由 Rust 直接启动，迁移子进程只通过父进程的匿名管道交还配置。
  if (
    managed &&
    process.env["CODEXLY_AUTOSTART_PARENT"] === String(process.ppid) &&
    !process.stdout.isTTY
  ) {
    process.stdout.write(data);
    return;
  }
  const env = { ...environment };
  delete env["CODEXLY_LAN_PASSWORD"];
  if (process.platform !== "win32") {
    if (!process.execve) throw new Error("Web 服务需要支持 execve 的 Node.js 24 或更高版本");
    accessSync(binary, constants.X_OK);
    // execve 仅保证继承标准流。先解除目录项再写入凭据，定位写保持 stdin 从头可读。
    const path = join(tmpdir(), `codexly-${randomUUID()}`);
    closeSync(0);
    const fd = openSync(path, "wx+", 0o600);
    unlinkSync(path);
    if (fd !== 0) throw new Error("无法传递 Web 启动配置");
    for (let offset = 0; offset < data.length;) {
      offset += writeSync(fd, data, offset, data.length - offset, offset);
    }
    process.execve(binary, [binary], env);
  }

  // Windows 没有进程替换。仅等待 Rust 完成初始化，控制台信号由服务直接接收。
  const child = spawn(binary, [], {
    env,
    // Windows 托管服务要在启动器退出后继续运行，前台服务仍与终端共享控制台信号。
    detached: !!managed,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: !!managed,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.once("exit", () => {
      reject(new Error("Rust Web Server 启动失败"));
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (!output.endsWith("CODEXLY_READY\n")) return;
      process.stdout.write(output.slice(0, -"CODEXLY_READY\n".length));
      resolve();
    });
    child.stdin.end(data);
  });
  child.stdout.destroy();
  child.unref();
}
