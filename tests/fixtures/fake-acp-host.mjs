import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
const { AcpHost, AcpProcess } = await import(
  process.env["CODEXLY_E2E_RUN_DIRECTORY"] ? "./acp.js" : "../../.test-dist/acp.js"
);

const fakeAgent = fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url));
// 仅替换外部 Agent 与自动安装目录。Rust 仍通过真实宿主协议读写 SQLite。
const control = process.env["CODEXLY_FIXTURE_CONTROL"];
const host = new AcpHost(process.argv[2], process.stdout, async (engine, scope, callbacks) => {
  if (control) {
    appendFileSync(join(control, "launches"), engine + "\n");
    if (engine === "codex" && existsSync(join(control, "codex-offline")))
      throw new Error("Codex unavailable");
    while (engine === "claude" && existsSync(join(control, "claude-restore"))) await delay(20);
  }
  return AcpProcess.start(
    // Windows 会锁定进程的工作目录，删除工作树的测试需要让模拟进程留在外层目录。
    {
      command: process.execPath,
      args: [fakeAgent],
      cwd: process.env["CODEXLY_FIXTURE_CWD"] ?? scope.rootPath,
    },
    callbacks,
  );
});
const list = async () => ({
  agents: [
    {
      engine: "codex",
      name: "Codex",
      description: "",
      installed: true,
      enabled: true,
      detected: true,
      environmentKeys: [],
      command: process.execPath,
    },
  ],
});
host.runtime.catalog.list = list;
host.runtime.catalog.refresh = list;
process.stdin.on("data", (chunk) => host.receive(chunk));
process.stdin.once("end", () => {
  void host.close();
});
