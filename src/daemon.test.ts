import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createRustWebServer } from "./rust-web-server.js";

const listen = { host: "127.0.0.1", port: 0 };

test("同时冷启动只投递一次，断开所有客户端不取消已经接收的写入", async () => {
  const root = await mkdtemp(join(tmpdir(), "daemon-commit-"));
  const executable = join(root, "host.mjs");
  const calls = join(root, "calls");
  const completed = join(root, "completed");
  await writeFile(
    executable,
    `
    import {createInterface} from "node:readline";
    import {appendFileSync,writeFileSync} from "node:fs";
    for await (const line of createInterface({input:process.stdin})) {
      const {id} = JSON.parse(line);
      appendFileSync(new URL("./calls", import.meta.url), "start\\n");
      setTimeout(() => {
        writeFileSync(new URL("./completed", import.meta.url), "done");
        console.log(JSON.stringify({id, result:{id:"turn",status:"running"}}));
      }, 750);
    }
  `,
  );
  const start = () =>
    createRustWebServer(
      { staticRoot: join(root, "web"), standaloneCwd: root, idleTimeoutMs: 250 },
      root,
      process.env,
      executable,
    );
  const first = start();
  const second = start();
  const submit = (base: string, text = "once") =>
    fetch(base + "/v1/temporary/submissions", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "same" },
      body: JSON.stringify({
        type: "acp-prompt",
        engine: "codex",
        initialConfig: null,
        input: { type: "prompt", text, attachments: [], skills: [] },
      }),
    });
  try {
    const [a, b] = await Promise.all([first.listen(listen), second.listen(listen)]);
    const requests = [submit(a), submit(b)].map(async (result) => result.catch(() => null));
    await expect.poll(() => readFile(calls, "utf8").catch(() => "")).toBe("start\n");
    expect((await submit(b, "changed")).status).toBe(409);
    await Promise.all([first.disconnect(), second.disconnect()]);
    await Promise.all(requests);
    await expect.poll(() => readFile(completed, "utf8").catch(() => "")).toBe("done");
    await expect
      .poll(() =>
        stat(join(root, ".daemon-endpoint")).then(
          () => true,
          () => false,
        ),
      )
      .toBe(false);
    const replay = await submit(await first.listen(listen));
    expect(replay.status).toBe(201);
    expect(await replay.json()).toMatchObject({ turn: { id: "turn" } });
    expect(await readFile(calls, "utf8")).toBe("start\n");
  } finally {
    await Promise.all([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("无客户端和待办时回收后台，端口再次访问会唤醒，局域网入口仍要求授权", async () => {
  const root = await mkdtemp(join(tmpdir(), "daemon-wake-"));
  const server = createRustWebServer(
    { staticRoot: root, access: { pairingCode: "pass" }, idleTimeoutMs: 250 },
    root,
  );
  const endpoint = join(root, ".daemon-endpoint");
  try {
    const url = await server.listen(listen);
    const first = await readFile(endpoint);
    if (process.platform !== "win32") expect((await stat(endpoint)).mode & 0o077).toBe(0);
    await expect
      .poll(() =>
        stat(endpoint).then(
          () => true,
          () => false,
        ),
      )
      .toBe(false);
    expect((await fetch(url + "/v1/projects")).status).toBe(401);
    expect((await readFile(endpoint)).equals(first)).toBe(false);
    expect((await fetch(url + "/v1/health")).ok).toBe(true);
    expect((await fetch(url + "/state-v2.sqlite3")).status).toBe(404);
    expect((await fetch(url + "/.daemon-endpoint")).status).toBe(404);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
