import { createHash } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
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
  const root = await realpath(await mkdtemp(join(tmpdir(), "daemon-create-")));
  const base = { staticRoot: join(root, "web"), standaloneCwd: root };
  const app = createRustWebServer(base, root);
  const scoped = createRustWebServer({ ...base, workspaceRoots: [root] }, root);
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
    const peer = await scoped.listen(listen);
    expect(await (await create(peer, "one")).json()).toEqual({ task });
    // 两个入口都能使用原目录和受管目录。首次并发创建只选择一个，重启不会再次分配。
    const [local, remote] = await Promise.all([create(origin, "shared"), create(peer, "shared")]);
    expect([local.status, remote.status]).toEqual([201, 201]);
    expect(await local.json()).toEqual(await remote.json());
    expect(await readFile(proof, "utf8")).toBe("keep");
  } finally {
    await Promise.all([scoped.close(), app.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "同一任务在两条项目连接中共享缓存保护，断网和切换只释放自己的视图",
  { timeout: 15_000 },
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "daemon-views-")));
    const workspace = join(root, "allowed");
    await mkdir(workspace);
    const app = createRustWebServer(
      { staticRoot: join(root, "web"), workspaceRoots: [workspace] },
      root,
    );
    const sockets: WebSocket[] = [];
    try {
      const origin = await app.listen(listen);
      const open = async () => {
        const socket = new WebSocket(
          origin.replace("http:", "ws:") + "/v1/temporary/events?afterSequence=0",
          { origin },
        );
        sockets.push(socket);
        const frame: unknown = (
          await once(socket, "message", { signal: AbortSignal.timeout(5000) })
        )[0];
        expect(JSON.parse(String(frame))).toMatchObject({ type: "connection.ready" });
        return socket;
      };
      const db = new DatabaseSync(join(root, "state-v2.sqlite3"));
      try {
        const create = async (key: string) => {
          const response = await fetch(origin + "/v1/temporary/tasks", {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": key },
            body: JSON.stringify({ engine: "codex" }),
          });
          const { task } = (await response.json()) as { task: { id: string } };
          db.prepare("UPDATE managed_tasks SET session_id=? WHERE id=?").run(key, task.id);
          return task.id;
        };
        const shared = await create("shared");
        const other = await create("other");
        const outside = await create("private");
        db.prepare("UPDATE managed_tasks SET cwd=? WHERE id=?").run(root, outside);
        // 历史锁仍使用旧客户端能识别的 state.sqlite3。任务和回执使用 state-v2.sqlite3。
        db.prepare("ATTACH DATABASE ? AS locks").run(join(root, "state.sqlite3"));
        const owner = (id: string) =>
          db
            .prepare(
              "SELECT owner FROM locks.acp_storage_locks WHERE resource LIKE 'history-cache:%' || ?",
            )
            .get(createHash("sha256").update(id).digest("hex"))?.["owner"];
        const a = await open();
        const b = await open();
        a.send(JSON.stringify({ taskViews: [shared, shared] }));
        await expect
          .poll(
            () =>
              db
                .prepare("SELECT name FROM locks.sqlite_master WHERE name='acp_storage_locks'")
                .get(),
            { timeout: 3000 },
          )
          .toBeDefined();
        await expect.poll(() => owner(shared), { timeout: 3000 }).toBeTypeOf("string");
        const protectedBy = owner(shared);
        b.send(JSON.stringify({ taskViews: [outside, shared, other] }));
        await expect.poll(() => owner(other), { timeout: 3000 }).toBeTypeOf("string");
        expect(owner(outside)).toBeUndefined();
        a.terminate();
        b.send(JSON.stringify({ taskViews: [shared] }));
        await expect.poll(() => owner(other), { timeout: 3000 }).toBeUndefined();
        expect(owner(shared)).toBe(protectedBy);
        // 旧客户端的退订没有这条连接的租约，不得撤销它。
        const status = await fetch(origin + "/v1/temporary/tasks/" + shared + "/unsubscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        expect(await status.json()).toMatchObject({ taskId: shared, status: "notLoaded" });
        expect(owner(shared)).toBe(protectedBy);
        b.terminate();
        await expect.poll(() => owner(shared), { timeout: 3000 }).toBeUndefined();
      } finally {
        db.close();
      }
    } finally {
      for (const socket of sockets) socket.terminate();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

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
      db.exec("PRAGMA busy_timeout=5000");
      for (const key of ["sent", "pending", "empty"]) {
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
        if (key === "empty") continue;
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
    const empty = tasks.get("empty");
    if (!empty) throw new Error("缺少旧版空任务");
    const remove = await fetch(url + "/v1/temporary/tasks/" + empty, {
      method: "DELETE",
      headers: { "content-type": "application/json", "idempotency-key": "delete" },
      body: "{}",
    });
    expect(remove.status).toBe(200);
    await app.close();
    url = await app.listen(listen);
    // 旧桌面任务已永久删除。同键重试不能退回新 ID 再次投递。
    expect(await (await submit("empty")).json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await (await submit("sent", "changed")).json()).toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "两个窗口从同一标题编辑时只提交一次，过期编辑不能覆盖新标题",
  { timeout: 15_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "daemon-rename-"));
    const open = () => createRustWebServer({ staticRoot: join(root, "web") }, root);
    const first = open(),
      second = open();
    try {
      const [a, b] = await Promise.all([first.listen(listen), second.listen(listen)]);
      const created = await fetch(a + "/v1/temporary/tasks", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "create" },
        body: JSON.stringify({ engine: "codex" }),
      });
      const { task } = (await created.json()) as { task: { id: string; title: string } };
      const rename = (base: string, key: string, title: string, expectedTitle?: unknown) =>
        fetch(base + "/v1/temporary/tasks/" + task.id + "/rename", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": key },
          body: JSON.stringify({ title, expectedTitle }),
        });
      const writes = await Promise.all([
        rename(a, "a", "窗口甲", task.title),
        rename(b, "b", "窗口乙", task.title),
      ]);
      expect(writes.map(({ status }) => status).sort((left, right) => left - right)).toEqual([
        200, 409,
      ]);
      const conflict = writes[0].ok ? writes[1] : writes[0];
      expect(await conflict.json()).toMatchObject({ code: "TASK_TITLE_CHANGED", retryable: false });
      const winner = writes[0].ok ? "窗口甲" : "窗口乙";
      // 同一目标重复提交不触发第二次原生写入，原值与最新标题都不匹配才提示冲突。
      expect((await rename(a, "retry", winner, task.title)).status).toBe(200);
      expect((await rename(a, "invalid", "覆盖", null)).status).toBe(400);
      expect((await rename(b, "stale", "覆盖", task.title)).status).toBe(409);
      expect((await rename(a, "fresh", "重新编辑", winner)).status).toBe(200);
      expect((await rename(b, "old-client", "兼容旧窗口")).status).toBe(200);
    } finally {
      await Promise.all([first.close(), second.close()]);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("不同入口并发保存应用偏好时只合并各自修改的字段", async () => {
  const root = await mkdtemp(join(tmpdir(), "daemon-preferences-"));
  const open = () => createRustWebServer({ staticRoot: join(root, "web") }, root);
  const first = open(),
    second = open();
  try {
    const [a, b] = await Promise.all([first.listen(listen), second.listen(listen)]);
    const path = "/v1/application-preferences";
    const patch = (base: string, key: string, fields: Record<string, string>) =>
      fetch(base + path, {
        method: "PATCH",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(fields),
      });
    const responses = await Promise.all([
      patch(a, "a", { followUpBehavior: "steer" }),
      patch(b, "b", { commitMessagePrompt: "中文提交" }),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    for (const base of [a, b]) {
      expect(await (await fetch(base + path)).json()).toMatchObject({
        followUpBehavior: "steer",
        commitMessagePrompt: "中文提交",
      });
    }
  } finally {
    await Promise.all([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("待办只传输变更，旧版仍能读取整页，重启后同键不能重复创建或恢复已删除记录", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "daemon-todo-")));
  const app = createRustWebServer({ staticRoot: join(root, "web") }, root);
  try {
    let base = await app.listen(listen);
    const headers = { "content-type": "application/json", "idempotency-key": "create" };
    const project = await fetch(base + "/v1/projects", {
      method: "POST",
      headers,
      body: JSON.stringify({ roots: [{ path: root }] }),
    });
    const {
      project: { id },
    } = (await project.json()) as { project: { id: string } };
    const todos = "/v1/projects/" + id + "/todos";
    const create = (view: string, text = "shared") =>
      fetch(base + todos + view, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: [{ type: "text", text }], attachments: [] }),
      });
    const change = "?view=change";
    const result = await create(change);
    expect(result.status).toBe(201);
    const saved = (await result.json()) as { todo: { id: string } };
    expect(saved).toMatchObject({ todo: { projectId: id, version: 1 } });
    expect(saved).not.toHaveProperty("todos");
    await app.close();
    base = await app.listen(listen);
    const old = await create("");
    expect(await old.json()).toEqual({ ...saved, todos: { data: [saved.todo] } });
    expect((await create(change, "changed")).status).toBe(409);
    const remove = await fetch(base + todos + "/" + saved.todo.id + change, {
      method: "DELETE",
      headers,
      body: JSON.stringify({ expectedVersion: 1 }),
    });
    expect(await remove.json()).toEqual({ deleted: true });
    await app.close();
    base = await app.listen(listen);
    expect((await create(change)).status).toBe(409);
    expect(await (await fetch(base + todos)).json()).toEqual({ data: [] });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("不同授权入口同时投递同一项目回合时各自核验权限并等待同一份持久回执", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "daemon-scopes-")));
  const workspace = join(root, "project");
  const denied = join(root, "other");
  const script = join(root, "host.mjs");
  await Promise.all([mkdir(workspace), mkdir(denied)]);
  await writeFile(
    script,
    `
    import {createInterface} from "node:readline";
    import {appendFileSync} from "node:fs";
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method}=JSON.parse(line);
      if(method==="prompt.start") {
        appendFileSync(new URL("./calls",import.meta.url),"x");
        setTimeout(()=>console.log(JSON.stringify({id,result:{id:"turn",status:"running"}})),400);
      } else console.log(JSON.stringify({id,result:false}));
    }`,
  );
  const server = (workspaceRoots: string[]) =>
    createRustWebServer(
      { staticRoot: join(root, "web"), workspaceRoots, idleTimeoutMs: 500 },
      root,
      process.env,
      script,
    );
  const servers = [server([]), server([workspace]), server([denied])] as const;
  try {
    const [local, peer, blocked] = await Promise.all([
      servers[0].listen(listen),
      servers[1].listen(listen),
      servers[2].listen(listen),
    ]);
    const post = (url: string, body: unknown) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "shared-key" },
        body: JSON.stringify(body),
      });
    const { project } = (await (
      await post(local + "/v1/projects", { roots: [{ path: workspace }] })
    ).json()) as { project: { id: string } };
    const path = "/v1/projects/" + project.id + "/submissions";
    const prompt = {
      type: "acp-prompt",
      engine: "codex",
      initialConfig: null,
      input: { type: "prompt", text: "once", attachments: [], skills: [] },
    };
    const [a, b] = await Promise.all([post(local + path, prompt), post(peer + path, prompt)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const first = (await a.json()) as { taskId: string };
    expect(await b.json()).toMatchObject({ taskId: first.taskId, turn: { id: "turn" } });
    const rejected = await post(blocked + path, prompt);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ code: "PROJECT_PATH_OUTSIDE_WORKSPACE" });
    expect(await readFile(join(root, "calls"), "utf8")).toBe("x");
  } finally {
    await Promise.all(servers.map((app) => app.close()));
    await rm(root, { recursive: true, force: true });
  }
});
