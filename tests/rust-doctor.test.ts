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
        const {id, method} = JSON.parse(line);
        appendFileSync(process.argv[2], method + "\\n");
        if (method !== "initialize" || process.env.CODEXLY_LAN_PASSWORD) process.exit(1);
        console.log(JSON.stringify({ jsonrpc:"2.0", id, result:{
          protocolVersion:1, agentInfo:{name:"fixture-acp",version:"1"},agentCapabilities:{},authMethods:[]
        }}));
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
    const run = (node = process.versions.node) =>
      promisify(execFile)(binary, ["--doctor", node, compiledAcpHost(), root], {
        env: {
          ...process.env,
          HOME: home,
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
    const { stdout } = await run();
    expect(stdout).toContain("ACP codex 协议 v1 (fixture-acp)");
    expect(stdout).not.toContain("ACP acp-fixture");
    expect(stdout).toContain("SQLite migration 35");
    expect(stdout).toContain("SQLite integrity_check ok");
    expect(stdout).toContain("SQLite journal_mode wal");
    expect(stdout).toContain("foreign_keys=ON synchronous=FULL busy_timeout=5000");
    expect(await readFile(log, "utf8")).toBe("initialize\n");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 20000);
