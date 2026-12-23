#!/usr/bin/env node

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const binary = fileURLToPath(
  new URL(
    `./codexly-web-server-${process.platform}-${process.arch}${windows ? ".exe" : ""}`,
    import.meta.url,
  ),
);
const args = ["--cli", process.execPath, process.version, ...process.argv.slice(2)];
try {
  if (!windows) {
    if (!process.execve) throw new Error();
    // execve 失败时 Node 可能已无法返回 JS，先为缺失文件和执行权限提供可读的修复提示。
    accessSync(binary, constants.X_OK);
    process.execve(binary, [binary, ...args], process.env);
  } else {
    // 同一个控制台会直接通知 Rust，等待子进程收尾，不重复发送 Ctrl+C。
    process.on("SIGINT", () => undefined);
    process.exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(binary, args, { stdio: "inherit" });
      child.once("error", reject);
      child.once("exit", (code) => {
        resolve(code ?? 1);
      });
    });
  }
} catch {
  console.error("无法启动 Codexly，请使用 Node.js 24+ 并重新安装当前平台的 npm 包。");
  process.exitCode = 1;
}
