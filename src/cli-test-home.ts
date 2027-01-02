import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { createRustWebServer } from "./rust-web-server.js";

export async function cliTestHome(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, "home");
  await mkdir(home);
  // CLI 关闭时，独立后台仍会保留数据库。让隔离入口先启动同一后台，
  // 在所有 CLI 退出后通过测试清场协议释放 SQLite 和 Windows 文件句柄。
  const app = createRustWebServer(
    { staticRoot: join(root, "web"), standaloneCwd: home, idleTimeoutMs: 60_000 },
    join(home, ".codexly"),
    { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: home },
  );
  onTestFinished(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  return { home, root };
}
