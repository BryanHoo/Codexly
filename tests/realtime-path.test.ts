import { createRustWebServer, registerFixtureAgents } from "../src/rust-web-server.js";
import { join } from "node:path";

import { legacyDatabase } from "../src/sqlite-fixture.js";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { CodexlyClient } from "@codexly/client";
import type { AgentEvent } from "@codexly/protocol";
import { expect, it } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";

it.each(["codex", "acp-fixture"] as const)(
  "streams a prompt from %s through the HTTP server and WebSocket",
  async (engine) => {
    const root = await mkdtemp(join(tmpdir(), "codexly-realtime-"));
    const db = legacyDatabase(join(root, "state-v2.sqlite3"));
    const projectId = "p";
    const taskId = "task-realtime";
    db.prepare("INSERT INTO managed_projects VALUES(?,'ACP project',?,'2026-07-23',0)").run(
      projectId,
      root,
    );
    db.prepare(
      "INSERT INTO managed_tasks VALUES(?,?,'ACP',?,?,'fixture-existing',?,0,0,'idle')",
    ).run(taskId, projectId, root, engine, Math.floor(Date.now() / 1000));
    registerFixtureAgents(root);
    const app = createRustWebServer(
      { staticRoot: join(root, "web"), workspaceRoots: [root] },
      root,
    );
    try {
      const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
      const client = new CodexlyClient({
        baseUrl,
        // Node 测试显式附带浏览器建立 WebSocket 时使用的同源 Origin。
        webSocketFactory: (url) =>
          new NodeWebSocket(url, { origin: baseUrl }) as unknown as WebSocket,
      });
      const { checkpoint, snapshot } = await client.readTask(projectId, taskId);
      expect(snapshot.turns).not.toHaveLength(0);
      const titles = await client.searchTasks({
        archived: false,
        kind: "tasks",
        engines: engine,
        query: "ACP",
      });
      expect(titles.data[0]?.task.id).toBe(taskId);
      const events: AgentEvent[] = [];
      let socketError: unknown;
      const unsubscribe = client.subscribeEvents({
        afterSequence: checkpoint.sequence,
        sessionId: checkpoint.sessionId,
        projectId,
        onEvent: (event) => {
          events.push(event);
        },
        onError: (error) => {
          socketError = error;
        },
        onResyncRequired: ({ reason }) => {
          socketError = new Error(reason);
        },
      });
      try {
        const prompt = await fetch(baseUrl + "/v1/projects/p/submissions", {
          method: "POST",
          headers: { "idempotency-key": "acp-realtime", "content-type": "application/json" },
          body: JSON.stringify({
            type: "acp-prompt",
            engine,
            taskId,
            input: { type: "prompt", text: "开始流式回复", attachments: [], skills: [] },
          }),
        });
        expect(prompt.status, await prompt.text()).toBe(201);
        // 智能体子进程与真实 WebSocket 都需要调度，给并行运行的 CI 留出完成事件的等待时间。
        await expect
          .poll(() => events.some(({ type }) => type === "turn.completed"), { timeout: 5_000 })
          .toBe(true);
        expect(socketError).toBeUndefined();
        expect(events.some(({ type }) => type === "turn.started")).toBe(true);
        expect(
          events
            .filter((event) => event.type === "message.delta")
            .map((event) => event.payload.delta)
            .join(""),
        ).toBe("流式回复完成");
        const history = await client.searchTasks({
          archived: false,
          kind: "history",
          query: "流式回复完成",
        });
        expect(history.data[0]?.task.id).toBe(taskId);
        const matches = await client.searchTaskOccurrences(projectId, taskId, "流式回复完成");
        expect(matches.data[0]?.snippet).toContain("流式回复完成");
        await expect(
          client.searchTaskOccurrences("temporary", taskId, "流式回复完成"),
        ).rejects.toMatchObject({ status: 404 });
        const group = {
          id: "q1",
          turnId: "completed",
          createdAt: "2026-09-12T00:00:00.000Z",
          questions: [{ title: "范围", options: null }],
          status: "pending" as const,
        };
        const insert = db.prepare("INSERT INTO async_questions VALUES(?,?,?,'pending',?)");
        for (const id of ["q1", "q2"])
          insert.run(projectId, taskId, id, JSON.stringify({ group: { ...group, id } }));
        expect(await client.listAsyncQuestions(projectId, taskId)).toEqual({ data: [] });
        expect(await client.dismissAsyncQuestions(projectId, taskId, ["q2"])).toEqual({
          data: [],
        });
        await expect(
          client.answerAsyncQuestion(projectId, taskId, "q2", ["回答"]),
        ).rejects.toMatchObject({ code: "ASYNC_QUESTION_RESOLVED" });
        const answer = await client.answerAsyncQuestion(projectId, taskId, "q1", [" 项目 "]);
        expect(answer).toMatchObject({
          input: { text: "范围\n项目" },
          question: { status: "answered" },
        });
        expect(await client.answerAsyncQuestion(projectId, taskId, "q1", ["项目"])).toEqual(answer);
        await expect(
          client.answerAsyncQuestion(projectId, taskId, "q1", ["其他"]),
        ).rejects.toMatchObject({ code: "ASYNC_QUESTION_RESOLVED" });
        expect(
          db
            .prepare(
              "SELECT status FROM async_questions WHERE project_id=? AND task_id=? ORDER BY id",
            )
            .all(projectId, taskId)
            .map((row) => row["status"]),
        ).toEqual(["answered", "dismissed"]);
      } finally {
        unsubscribe();
      }
    } finally {
      await app.close();
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("不同启动目录复用临时任务的实际工作区，允许授权端中断并拒绝越权重试", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codexly-replay-")));
  const workspace = join(root, "workspace");
  const other = join(root, "other");
  const data = join(root, "state");
  await Promise.all([mkdir(workspace), mkdir(other)]);
  registerFixtureAgents(data);
  const server = (standaloneCwd: string, workspaceRoots: string[]) =>
    createRustWebServer({ staticRoot: join(root, "web"), standaloneCwd, workspaceRoots }, data);
  const apps = [server(workspace, [workspace]), server(root, []), server(other, [other])] as const;
  const connect = async (app: (typeof apps)[number]) =>
    new CodexlyClient({ baseUrl: await app.listen({ host: "127.0.0.1", port: 0 }) });
  try {
    const source = await connect(apps[0]);
    const peer = await connect(apps[1]);
    const denied = await connect(apps[2]);
    const project = "temporary";
    const send = (client: CodexlyClient) =>
      client.submitTask(
        project,
        {
          type: "acp-prompt",
          engine: "codex",
          initialConfig: null,
          input: { type: "prompt", text: "等待中断", attachments: [], skills: [] },
        },
        { idempotencyKey: "shared" },
      );
    const { taskId, turn } = await send(source);
    await expect
      .poll(() => peer.getTaskActivities(), { timeout: 5000 })
      .toMatchObject({ data: [{ taskId, status: "running" }] });
    expect(await send(peer)).toMatchObject({
      taskId,
      turn: { id: turn.id },
      createdTask: { workspacePath: workspace },
    });
    await expect(send(denied)).rejects.toMatchObject({ status: 400 });
    expect(await denied.getTaskActivities()).toEqual({ data: [] });
    // 旧临时会话有宿主的目录绑定，但不属于可清理的受管目录。重试不得另建目录或索引。
    await expect(
      stat(join(data, "temporary-workspace-index", taskId + ".json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await peer.interruptTurn(project, taskId, turn.id)).toEqual({
      taskId,
      turnId: turn.id,
      status: "interrupting",
    });
    await expect
      .poll(async () => (await source.readTask(project, taskId)).snapshot.turns, { timeout: 5000 })
      .toMatchObject([{ id: turn.id, status: "interrupted" }]);
  } finally {
    await Promise.all(apps.map((app) => app.close()));
    await rm(root, { recursive: true, force: true });
  }
});

it("受限入口只读写全局及已授权项目的提示词，阻止越权导入、并发覆盖和删除后重放", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "prompts-scope-")));
  const visible = join(root, "visible");
  const hidden = join(root, "hidden");
  await Promise.all([mkdir(visible), mkdir(hidden)]);
  const server = (workspaceRoots: string[]) =>
    createRustWebServer({ staticRoot: join(root, "web"), workspaceRoots }, root);
  const owner = server([]);
  const peer = server([visible]);
  const listen = { host: "127.0.0.1", port: 0 };
  try {
    const full = new CodexlyClient({ baseUrl: await owner.listen(listen) });
    const limited = new CodexlyClient({ baseUrl: await peer.listen(listen) });
    const global = { id: "common", name: "共享", content: "共用" };
    const own = {
      id: "a",
      name: "清单",
      content: "可见",
      projectId: (await full.addProject([visible])).project.id,
    };
    const other = {
      id: "b",
      name: "清单",
      content: "私有",
      projectId: (await full.addProject([hidden])).project.id,
    };
    await full.syncSavedPrompts({ action: "import", prompts: [global, other] });
    const permitted = [global, own];
    const create = { action: "save", prompt: own, expected: null } as const;
    expect(await limited.syncSavedPrompts(create)).toEqual(permitted);
    expect(await limited.syncSavedPrompts(create)).toEqual(permitted);
    expect.soft(await limited.syncSavedPrompts({ action: "list" })).toEqual(permitted);
    const outside = { ...other, id: own.id, name: "转出" };
    const denied = { status: 400, code: "PROJECT_PATH_OUTSIDE_WORKSPACE" };
    for (const request of [
      { action: "save", prompt: outside },
      { action: "save", prompt: { ...global, id: other.id, name: "转入" } },
      { action: "remove", id: other.id },
      { action: "remove", id: other.id, expected: { ...other, content: "错" } },
      {
        action: "import",
        prompts: [
          { ...global, id: "c" },
          { ...other, id: "d" },
        ],
      },
    ] as const) {
      await expect.soft(limited.syncSavedPrompts(request)).rejects.toMatchObject(denied);
    }
    expect(await full.syncSavedPrompts({ action: "list" })).toEqual([global, other, own]);

    // 两个独立入口使用同一基线并发编辑，只能有一份生效。赢家重试和重复删除仍应成功。
    const edit = (content: string) =>
      ({ action: "save", expected: own, prompt: { ...own, content } }) as const;
    const first = edit("本机");
    const second = edit("远端");
    const results = await Promise.allSettled([
      full.syncSavedPrompts(first),
      limited.syncSavedPrompts(second),
    ]);
    const changed = { status: 409, code: "SAVED_PROMPT_CHANGED", retryable: false };
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: changed,
    });
    const winner = results[0].status === "fulfilled" ? first : second;
    const remove = (expected: typeof global) =>
      ({ action: "remove", id: own.id, expected }) as const;
    await expect(limited.syncSavedPrompts(remove(global))).rejects.toMatchObject({
      status: 400,
      code: "INVALID_REQUEST",
    });
    await expect(limited.syncSavedPrompts(remove(own))).rejects.toMatchObject(changed);
    await expect(full.syncSavedPrompts(create)).rejects.toMatchObject(changed);
    expect(await limited.syncSavedPrompts(winner)).toEqual([global, winner.prompt]);
    expect(await full.syncSavedPrompts(remove(winner.prompt))).toEqual([global, other]);
    expect(await limited.syncSavedPrompts(remove(winner.prompt))).toEqual([global]);
    for (const request of [winner, create]) {
      await expect(limited.syncSavedPrompts(request)).rejects.toMatchObject(changed);
    }
    expect(await full.syncSavedPrompts({ action: "list" })).toEqual([global, other]);
  } finally {
    await Promise.all([owner.close(), peer.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
