import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createRustWebServer } from "./rust-web-server.js";

const listen = { host: "127.0.0.1", port: 0 };
const progress = "/v1/acp/registry/progress";

async function fixture(script: string) {
  const directory = await mkdtemp(join(tmpdir(), "acp-transport-"));
  const path = join(directory, "host.mjs");
  await writeFile(
    path,
    `
    import {createInterface} from "node:readline";
    import {appendFileSync} from "node:fs";
    const mark = value => appendFileSync(new URL("./marks",import.meta.url),value);
    ${script}
  `,
  );
  const start = () => createRustWebServer({ staticRoot: directory }, directory, process.env, path);
  const server = start();
  return {
    server,
    start,
    marks: () => readFile(join(directory, "marks"), "utf8").catch(() => ""),
    async close() {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("注册表安装和移除只向宿主传递引擎标识，拒绝附加参数", async () => {
  const app = await fixture(`
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params}=JSON.parse(line);
      console.log(JSON.stringify({id,result:{method,params}}));
    }
  `);
  try {
    const origin = await app.server.listen(listen);
    for (const action of ["install", "remove"]) {
      const post = (body: object) =>
        fetch(origin + "/v1/acp/registry/" + action, {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify(body),
        });
      const params = { engine: "codex" };
      const response = await post(params);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ method: "agents." + action, params });
      const invalid = await post({ ...params, path: "other" });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ code: "INVALID_REQUEST" });
    }
  } finally {
    await app.close();
  }
});

test("目录和安装失败在本机及转发路径上保留宿主诊断", async () => {
  const errors = {
    codex: "ACP_NODE_NOT_FOUND",
    "acp-antigravity-acp": "写入 Agent 安装目录失败：磁盘空间不足（ENOSPC）",
    list: "创建 Agent 安装目录失败：权限不足（EACCES）",
  };
  const app = await fixture(`
    const errors = ${JSON.stringify(errors)};
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params}=JSON.parse(line);
      const detail = method === "agents.list" ? errors.list : errors[params.engine];
      console.log(JSON.stringify({id,error:"ACP_AGENT_INSTALL_FAILED:"+detail}));
    }
  `);
  const peer = app.start();
  try {
    const origin = await app.server.listen(listen);
    const remote = await peer.listen(listen);
    for (const [base, engine] of [
      [origin, "codex"],
      [remote, "acp-antigravity-acp"],
    ] as const) {
      const response = await fetch(base + "/v1/acp/registry/install", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": engine },
        body: JSON.stringify({ engine }),
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        code: "ACP_AGENT_INSTALL_FAILED",
        message: errors[engine],
        retryable: false,
      });
    }
    const list = await fetch(remote + "/v1/acp/registry");
    expect(list.status).toBe(422);
    expect(await list.json()).toEqual({
      code: "ACP_AGENT_INSTALL_FAILED",
      message: errors.list,
      retryable: false,
    });
  } finally {
    await peer.close();
    await app.close();
  }
});

test(
  "32 个 HTTP 请求断开后释放槽位并按原 ID 取消，转发与本机请求均可继续",
  { timeout: 15000 },
  async () => {
    const app = await fixture(`
    const pending = new Set();
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,cancelId}=JSON.parse(line);
      if (method==="agent.inspect") { pending.add(id); mark("q"); }
      else if (cancelId) { if (pending.delete(cancelId)) mark("c"); }
      else console.log(JSON.stringify({id,result:{pending:pending.size}}));
    }
  `);
    const peer = app.start();
    const controller = new AbortController();
    try {
      const origin = await app.server.listen(listen);
      const remote = await peer.listen(listen);
      const calls = Array.from({ length: 32 }, () =>
        fetch(origin + "/v1/acp/agents/codex", { signal: controller.signal }).catch(() => null),
      );
      await expect.poll(app.marks, { timeout: 4000 }).toBe("q".repeat(32));
      controller.abort();
      await Promise.all(calls);
      await expect.poll(app.marks, { timeout: 2000 }).toBe("q".repeat(32) + "c".repeat(32));
      for (const base of [remote, origin]) {
        expect(
          await (await fetch(base + progress, { signal: AbortSignal.timeout(2000) })).json(),
        ).toEqual({ pending: 0 });
      }
    } finally {
      controller.abort();
      await peer.close();
      await app.close();
    }
  },
);

test("宿主读取大请求前同步写满 stdout，双向管道仍可推进", { timeout: 15000 }, async () => {
  const app = await fixture(`
    const frame=Buffer.from(JSON.stringify({id:9999,result:"x".repeat(1024*1024)})+"\\n");
    await new Promise(resolve=>process.stdout.write(frame,resolve));
    for await (const line of createInterface({input:process.stdin})) {
      const {id,params}=JSON.parse(line);
      console.log(JSON.stringify({id,result:{length:params.text.length}}));
    }
  `);
  try {
    const origin = await app.server.listen(listen);
    const text = "x".repeat(480 * 1024);
    const res = await fetch(origin + "/v1/application-preferences/instructions", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "large" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(3000),
    });
    expect(await res.json()).toEqual({ length: text.length });
  } finally {
    await app.close();
  }
});

test("宿主断线后立即请求会等旧进程退出并使用新宿主", async () => {
  const app = await fixture(`
    import {existsSync} from "node:fs";
    const recovering = existsSync(new URL("./marks", import.meta.url));
    for await (const line of createInterface({input:process.stdin})) {
      mark("q");
      if (!recovering) {
        // 管道先失效，旧进程仍驻留，直至监督任务清理它。
        console.log("invalid");
        setInterval(() => {}, 60000);
        break;
      }
      console.log(JSON.stringify({id:JSON.parse(line).id,result:{pending:0}}));
    }
  `);
  try {
    const origin = await app.server.listen(listen);
    expect((await fetch(origin + progress)).status).toBe(503);
    const next = await fetch(origin + progress);
    expect(next.status).toBe(200);
    expect(await next.json()).toEqual({ pending: 0 });
    expect(await app.marks()).toBe("qq");
  } finally {
    await app.close();
  }
});

test("宿主崩溃后回收仍持有 stdout 的后代进程", { timeout: 15000 }, async () => {
  const app = await fixture(`
    import {spawn} from "node:child_process";
    process.stdin.once("data",()=>{
      const child=spawn(process.execPath,["-e","setTimeout(()=>{},8000)"],{stdio:["ignore","inherit","ignore"]});
      mark(String(child.pid));
      process.exit(1);
    });
  `);
  try {
    const origin = await app.server.listen(listen);
    const res = await fetch(origin + progress, { signal: AbortSignal.timeout(3000) });
    expect(res.status).toBe(503);
    const pid = Number(await app.marks());
    expect(pid).toBeGreaterThan(0);
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  } finally {
    await app.close();
  }
});
