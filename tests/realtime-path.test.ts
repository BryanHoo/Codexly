import { createRustWebServer } from "../src/rust-web-server.js";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { SqliteStateRepository } from "@codexly/server";
import { CodexlyClient } from "@codexly/client";
import type { AgentEvent } from "@codexly/protocol";
import { expect, it } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";

import {
  createWorkspace,
  repositories,
} from "../packages/server/src/sqlite-state-repository.test-support.js";

it.each(["codex", "claude"] as const)(
  "streams a %s ACP prompt through the HTTP server and WebSocket",
  async (engine) => {
    const root = await createWorkspace();
    const store = await SqliteStateRepository.open(join(root, "state-v2.sqlite3"));
    repositories.push(store);
    const project = {
      id: "p",
      createdAt: "2026-07-23T00:00:00.000Z",
      name: "ACP project",
      roots: [{ id: "root", path: root }],
    };
    await store.catalog("project.put", {
      id: project.id,
      createdAt: project.createdAt,
      name: project.name,
      path: root,
    });
    await store.catalog("task.put", {
      id: "task-realtime",
      projectId: project.id,
      title: "ACP",
      cwd: root,
      provider: engine,
      sessionId: "fixture-existing",
      updatedAt: Math.floor(Date.now() / 1_000),
      pinned: false,
      archived: false,
      status: "idle",
    });
    const host = fileURLToPath(new URL("./fixtures/fake-acp-host.mjs", import.meta.url));
    const app = createRustWebServer(
      { staticRoot: join(root, "web"), workspaceRoots: [root] },
      root,
      process.env,
      host,
    );
    try {
      const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
      const client = new CodexlyClient({
        baseUrl,
        // Node 测试显式附带浏览器建立 WebSocket 时使用的同源 Origin。
        webSocketFactory: (url) =>
          new NodeWebSocket(url, { origin: baseUrl }) as unknown as WebSocket,
      });
      const taskId = "task-realtime";
      const { checkpoint, snapshot } = await client.readTask(project.id, taskId);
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
        projectId: project.id,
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
        const matches = await client.searchTaskOccurrences(project.id, taskId, "流式回复完成");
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
        await store.discoverAsyncQuestions(project.id, taskId, [group, { ...group, id: "q2" }]);
        expect(await client.listAsyncQuestions(project.id, taskId)).toEqual({ data: [] });
        expect(await client.dismissAsyncQuestions(project.id, taskId, ["q2"])).toEqual({
          data: [],
        });
        await expect(
          client.answerAsyncQuestion(project.id, taskId, "q2", ["回答"]),
        ).rejects.toMatchObject({ code: "ASYNC_QUESTION_RESOLVED" });
        const answer = await client.answerAsyncQuestion(project.id, taskId, "q1", [" 项目 "]);
        expect(answer).toMatchObject({
          input: { text: "范围\n项目" },
          question: { status: "answered" },
        });
        expect(await client.answerAsyncQuestion(project.id, taskId, "q1", ["项目"])).toEqual(
          answer,
        );
        await expect(
          client.answerAsyncQuestion(project.id, taskId, "q1", ["其他"]),
        ).rejects.toMatchObject({ code: "ASYNC_QUESTION_RESOLVED" });
        expect(
          (await store.listAsyncQuestions(project.id, taskId)).map((r) => r.group.status),
        ).toEqual(["answered", "dismissed"]);
      } finally {
        unsubscribe();
      }
    } finally {
      await app.close();
    }
  },
);
