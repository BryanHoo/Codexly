import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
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
    let busy = true;
    for await (const line of createInterface({input:process.stdin})) {
      const {id, method} = JSON.parse(line);
      if (method === "host.pending") {
        console.log(JSON.stringify({id, result:busy}));
        continue;
      }
      appendFileSync(new URL("./calls", import.meta.url), "start\\n");
      setTimeout(() => {
        console.log(JSON.stringify({id, result:{id:"turn",status:"running"}}));
        setTimeout(() => {
          busy = false;
          writeFileSync(new URL("./completed", import.meta.url), "done");
          console.log(JSON.stringify({projectId:"temporary",event:{type:"turn.completed",
            taskId:"task",turnId:"turn",payload:{turn:{id:"turn",status:"completed"}}}}));
        // 已交付回执，独立的子任务继续执行，持续时间超过两次空闲复核。
        }, 825);
      }, 750);
    }
  `,
  );
  const start = () =>
    createRustWebServer(
      { staticRoot: join(root, "web"), standaloneCwd: root, idleTimeoutMs: 350 },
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
    await expect
      .poll(() => readFile(completed, "utf8").catch(() => ""), { timeout: 3000 })
      .toBe("done");
    await expect
      .poll(() =>
        stat(join(root, ".daemon-endpoint")).then(
          () => true,
          () => false,
        ),
      )
      .toBe(false);
    // 空闲时间从最后一个回合完成时计算，不能把无人观看的执行时间计入。
    expect(Date.now() - (await stat(completed)).mtimeMs).toBeGreaterThanOrEqual(330);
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

test("任务创建跨连接和重启幂等，临时工作区独立且不可由请求指定", async () => {
  const root = await mkdtemp(join(tmpdir(), "daemon-create-"));
  const app = createRustWebServer({ staticRoot: join(root, "web") }, root);
  const create = (origin: string, key: string, input: object = { engine: "codex" }) =>
    fetch(origin + "/v1/temporary/tasks", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(input),
    });
  try {
    let origin = await app.listen(listen);
    const first = await create(origin, "one");
    expect(first.status).toBe(201);
    const { task } = (await first.json()) as { task: { id: string; workspacePath: string } };
    const proof = join(task.workspacePath, "user-file");
    expect(task.workspacePath.endsWith(join("temporary-workspaces", task.id))).toBe(true);
    await writeFile(proof, "keep");
    const preview = (id: string) =>
      fetch(
        origin +
          "/v1/temporary/files/text?" +
          new URLSearchParams({
            path: "user-file",
            taskId: id,
            rootPath: root,
          }).toString(),
      );
    const file = await preview(task.id);
    expect(file.status).toBe(200);
    expect(await file.text()).toContain("keep");
    expect((await preview("unknown")).status).toBe(404);
    await app.close();
    origin = await app.listen(listen);
    expect(await (await create(origin, "one")).json()).toEqual({ task });
    expect((await create(origin, "one", { engine: "acp-other" })).status).toBe(409);
    const second = (await (await create(origin, "two")).json()) as {
      task: { id: string; workspacePath: string };
    };
    expect(second.task.workspacePath).not.toBe(task.workspacePath);
    expect((await preview(second.task.id)).status).toBe(404);
    expect((await create(origin, "bad", { workspacePath: root })).status).toBe(400);
    expect(await readFile(proof, "utf8")).toBe("keep");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("升级前的桌面首发回执与未决请求不能触发第二次执行", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "daemon-receipt-")));
  const app = createRustWebServer({ staticRoot: join(root, "web") }, root);
  const project = "temporary";
  const input = { attachments: [], skills: [], text: "keep", type: "prompt" };
  try {
    await app.listen(listen);
    await app.close();
    const db = new DatabaseSync(join(root, "state-v2.sqlite3"));
    const tasks = new Map<string, string>();
    try {
      await mkdir(join(root, "temporary-workspace-index"), { recursive: true });
      for (const key of ["sent", "pending"]) {
        const length = Buffer.alloc(8);
        length.writeBigUInt64BE(BigInt(project.length));
        const id =
          "acp-" + createHash("sha256").update(length).update(project).update(key).digest("hex");
        tasks.set(key, id);
        const dir = join(root, "temporary-workspaces", id);
        await mkdir(dir, { recursive: true });
        await writeFile(join(root, "temporary-workspace-index", id + ".json"), JSON.stringify(dir));
        const old = JSON.stringify([project, { idempotencyKey: key, input, taskId: id }]);
        db.prepare(
          "INSERT INTO managed_tasks VALUES(?,NULL,'old',?,'codex',NULL,1000,0,0,'idle')",
        ).run(id, dir);
        db.prepare(
          "INSERT INTO native_acp_submissions(project_id,submission_key,task_id,fingerprint,result_json,updated_at,reserved) VALUES(?,?,?,?,?,?,1)",
        ).run(
          project,
          key,
          id,
          createHash("sha256").update(old).digest("hex"),
          key === "sent" ? JSON.stringify({ id: "old-turn", status: "completed" }) : null,
          Date.now(),
        );
      }
    } finally {
      db.close();
    }
    let url = await app.listen(listen);
    const submit = (key: string, text = "keep") =>
      fetch(url + "/v1/temporary/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({
          type: "acp-prompt",
          engine: "codex",
          initialConfig: null,
          input: { ...input, text },
        }),
      });
    expect(await (await submit("sent")).json()).toMatchObject({
      taskId: tasks.get("sent"),
      turn: { id: "old-turn" },
    });
    expect(await (await submit("pending")).json()).toMatchObject({
      code: "SUBMISSION_OUTCOME_UNKNOWN",
    });
    await app.close();
    url = await app.listen(listen);
    expect(await (await submit("sent", "changed")).json()).toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
