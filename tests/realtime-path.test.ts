import { createRustWebServer, registerFixtureAgents } from "../src/rust-web-server.js";
import { join } from "node:path";

import { legacyDatabase } from "../src/sqlite-fixture.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { CodexlyClient } from "@codexly/client";
import type { AgentEvent } from "@codexly/protocol";
import { expect, it } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";

it.each(["codex", "acp-fixture"] as const)(
  "streams an ACP prompt from %s through the HTTP server and WebSocket",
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
        // ACP 子进程与真实 WebSocket 都需要调度，给并行运行的 CI 留出完成事件的等待时间。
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
