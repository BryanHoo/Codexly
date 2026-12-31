import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { binary, compiledAcpHost } from "../src/rust-web-server.js";

it("doctor 通过编译宿主只握手已启用的精选 Agent，失败时不开库", async () => {
  const home = await mkdtemp(join(tmpdir(), "doctor test "));
  try {
    const root = join(home, ".codexly");
    const agents = join(root, "engines", "acp", "agents");
    await mkdir(agents, { recursive: true });
    const script = join(home, "agent.mjs");
    const log = join(home, "requests");
    await writeFile(
      script,
      `
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      createInterface({input:process.stdin}).on("line", line => {
        const {id, method,params} = JSON.parse(line);
        appendFileSync(process.argv[2], method + "\\n");
        if (process.argv[3]!=="app-server" || process.env.CODEXLY_LAN_PASSWORD) process.exit(1);
        if(method==="initialized")return;
        if (method !== "initialize" || params.protocolVersion || !params.capabilities?.experimentalApi)process.exit(2);
        const result=process.env.TEST_LEGACY ? {protocolVersion:1,agentCapabilities:{}} : {userAgent:"codexly/0.180.0 (fixture)"};
        console.log(JSON.stringify({ id,result }));
      });
    `,
    );
    const register = (engine: string, enabled: boolean, entry = script) =>
      writeFile(
        join(agents, engine + ".json"),
        JSON.stringify({
          engine,
          name: engine,
          command: process.execPath,
          args: [entry, log],
          enabled,
        }),
      );
    const run = (node = process.versions.node, legacy = false) =>
      promisify(execFile)(binary, ["--doctor", node, compiledAcpHost(), root], {
        env: {
          ...process.env,
          HOME: home,
          CODEX_PATH: undefined,
          TEST_LEGACY: legacy ? "1" : undefined,
          USERPROFILE: home,
          CODEXLY_HOME: root,
          CODEXLY_LAN_PASSWORD: "private",
        },
      });
    await expect(run("22.14.0")).rejects.toThrow("需要 Node.js 24");
    await register("codex", true, join(home, "missing.mjs"));
    await expect(run()).rejects.toThrow("ACP");
    await expect(readFile(join(root, "state-v2.sqlite3"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await register("codex", true);
    await register("acp-fixture", true);
    // 仅返回 ACP 初始化响应的同名可执行文件不能通过 Codex 原生探测。
    await expect(run(process.versions.node, true)).rejects.toThrow("ACP");
    await expect(readFile(join(root, "state-v2.sqlite3"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const { stdout } = await run();
    expect(stdout).toContain("Codex App Server 0.180.0 (stdio)");
    expect(stdout).not.toContain("ACP acp-fixture");
    expect(stdout).toContain("SQLite migration 35");
    expect(stdout).toContain("SQLite integrity_check ok");
    expect(stdout).toContain("SQLite journal_mode wal");
    expect(stdout).toContain("foreign_keys=ON synchronous=FULL busy_timeout=5000");
    expect(await readFile(log, "utf8")).toBe("initialize\ninitialize\ninitialized\n");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 20000);
