import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { CodexlyClient } from "@codexly/client";

export async function withWebGateway(test: (client: CodexlyClient) => Promise<void>) {
  const applicationDirectory = process.env.CODEXLY_WDIO_DATA;
  const app = process.env.CODEXLY_WDIO_APP;
  if (
    !app ||
    !applicationDirectory ||
    !existsSync(join(applicationDirectory, ".daemon-endpoint"))
  ) {
    throw new Error("Isolated desktop daemon has not started");
  }
  const root = dirname(applicationDirectory);
  const staticRoot = join(root, "web");
  mkdirSync(staticRoot, { recursive: true });
  const binary = (name: string) =>
    join(dirname(app), name + (process.platform === "win32" ? ".exe" : ""));
  const gateway = spawn(binary("codexly-daemon"), [], {
    cwd: root,
    env: { ...process.env, CODEX_HOME: join(root, ".codex") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(gateway, "exit");
  try {
    // 与 Web 启动脚本使用同一标准输入协议。端口由操作系统分配，关闭 stdin 只退出此入口。
    gateway.stdin.write(
      JSON.stringify({
        host: "127.0.0.1",
        port: 0,
        applicationDirectory,
        staticRoot,
        acpHost: binary("acp-host"),
        standaloneCwd: root,
        node: process.execPath,
      }) + "\n",
    );
    const lines = createInterface({ input: gateway.stdout });
    const [ready] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10000) }),
      exit.then(() => []),
    ]);
    const port = Number(ready);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Web gateway failed to bind");
    await test(new CodexlyClient({ baseUrl: `http://127.0.0.1:${port}` }));
  } finally {
    gateway.stdin.end();
    const timer = setTimeout(() => gateway.kill(), 5000);
    try {
      await exit;
    } finally {
      clearTimeout(timer);
    }
  }
}
