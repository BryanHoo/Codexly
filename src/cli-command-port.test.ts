import { createServer } from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("fails at the last occupied port without opening a browser", async () => {
  const root = await mkdtemp(join(tmpdir(), "cli-port-"));
  const busy = createServer();
  try {
    busy.listen(65535, "127.0.0.1");
    // 端口已被其他进程占用时，测试前提同样成立，仍须验证 CLI 的真实退出行为。
    await once(busy, "listening").catch((error: unknown) => {
      expect(error).toMatchObject({ code: "EADDRINUSE" });
    });
    const child = spawn(
      process.execPath,
      ["dist/cli.js", "start", "--no-open", "--port", "65535"],
      {
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          CODEX_HOME: root,
          CODEXLY_STARTUP_UPDATE_APPLIED: "1",
        },
        timeout: 15000,
      },
    );
    let message = "";
    child.stderr.on("data", (data: Buffer) => {
      message += data.toString();
    });
    expect(await once(child, "close")).toEqual([1, null]);
    expect(message).toContain("AddrInUse");
    await expect(readFile(join(root, ".codexly/logs/web-65535.log"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    busy.close();
    await rm(root, { recursive: true, force: true });
  }
});
