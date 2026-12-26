import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";

it("生命周期通道不可连接时，CodeFree O 启动器拒绝加载适配器", () => {
  const root = mkdtempSync(join(tmpdir(), "codefree-launch-"));
  try {
    const entry = join(root, "cli.mjs");
    copyFileSync(new URL("../../codefree-o-acp/cli.js", import.meta.url), entry);
    // 使用 Node 代替原生程序，确认失败来自生命周期通道，避免缺失二进制导致误通过。
    const binary = join(root, `codefree-o-acp-${process.platform}-${process.arch}`);
    if (process.platform === "win32") copyFileSync(process.execPath, binary + ".exe");
    else symlinkSync(process.execPath, binary);
    const env: NodeJS.ProcessEnv = { ...process.env, CODEFREE_O_PATH: process.execPath };
    delete env["CODEXLY_ACP_LIFETIME_SOCKET"];
    const launch = () =>
      spawnSync(process.execPath, [entry, "-e", 'console.log("started")'], {
        encoding: "utf8",
        env,
        timeout: 7000,
      });
    expect(launch().stdout.trim()).toBe("started");
    env["CODEXLY_ACP_LIFETIME_SOCKET"] = join(root, "missing.sock");
    const child = launch();
    expect(child.status).toBe(1);
    expect(child.stdout).toBe("");
    expect(child.stderr.trim()).toBe("CodeFree O ACP 启动或连接失败");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
