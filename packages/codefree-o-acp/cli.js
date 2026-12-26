#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

async function run() {
  const target =
    process.platform + "-" + process.arch + (process.platform === "win32" ? ".exe" : "");
  const adapter = fileURLToPath(new URL("./codefree-o-acp-" + target, import.meta.url));
  process.env.CODEFREE_O_PATH ??= createRequire(import.meta.url).resolve(
    "@srdcloud/codefree-o/bin/codefree-o.exe",
  );

  // 启动器是宿主创建的 Unix 进程组组长。宿主崩溃时一并终止适配器、serve 和工具。
  const path = process.env.CODEXLY_ACP_LIFETIME_SOCKET;
  if (path !== undefined && process.argv[2] !== "models") {
    if (!isAbsolute(path)) throw new Error("Invalid ACP lifetime path");
    const socket = createConnection({ path });
    socket.setTimeout(5000, () => socket.destroy(new Error("ACP lifetime connection timeout")));
    await once(socket, "connect");
    socket.setTimeout(0);
    socket.unref();
    socket.on("error", () => socket.destroy());
    socket.on("data", () => socket.destroy());
    socket.once("close", () => {
      try {
        process.kill(-process.pid, "SIGKILL");
      } catch {
        process.kill(process.pid, "SIGKILL");
      }
    });
  }
  const child = spawn(adapter, process.argv.slice(2), { stdio: "inherit", windowsHide: true });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  const [code] = await once(child, "exit");
  return code ?? 1;
}

try {
  process.exitCode = await run();
} catch {
  console.error("CodeFree O ACP 启动或连接失败");
  process.exitCode = 1;
}
