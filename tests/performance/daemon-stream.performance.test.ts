import { CodexlyClient } from "@codexly/client";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { createRustWebServer, registerFixtureAgents } from "../../src/rust-web-server.js";

it.each(["codex", "acp-fixture"] as const)(
  "三个 SDK 客户端按序接收 %s 增量并在断线后补发",
  async (engine) => {
    const root = await mkdtemp(join(tmpdir(), "codexly-stream-"));
    registerFixtureAgents(root);
    const readers = Array.from({ length: 3 }, () => ({
      app: createRustWebServer({ staticRoot: join(root, "web"), standaloneCwd: root }, root),
      connects: 0,
      done: false,
      order: [] as number[],
      delays: [] as number[],
    }));
    const unsubscribe: (() => void)[] = [];
    const projectId = "temporary";
    try {
      const clients = await Promise.all(
        readers.map(async (reader) => {
          const baseUrl = await reader.app.listen({ host: "127.0.0.1", port: 0 });
          let socket: NodeWebSocket;
          const client = new CodexlyClient({
            baseUrl,
            webSocketFactory: (url) => {
              socket = new NodeWebSocket(url, { origin: baseUrl });
              return socket as unknown as WebSocket;
            },
          });
          return {
            client,
            disconnect: () => {
              socket.terminate();
            },
            reader,
          };
        }),
      );
      const client = clients[0]?.client;
      assert.isDefined(client);
      const prompt = (text: string) => ({
        type: "prompt" as const,
        text,
        attachments: [],
        skills: [],
      });
      const { taskId } = await client.submitTask(projectId, {
        type: "acp-prompt",
        engine,
        initialConfig: null,
        input: prompt("预热会话"),
      });
      const snapshot = () => client.readTask(projectId, taskId);
      await expect
        .poll(async () => (await snapshot()).snapshot.turns[0]?.status, { timeout: 10000 })
        .toBe("completed");
      const { checkpoint } = await snapshot();
      const errors: string[] = [];
      for (const { client, reader, disconnect } of clients) {
        let drop = reader === readers[2];
        unsubscribe.push(
          client.subscribeEvents({
            projectId,
            sessionId: checkpoint.sessionId,
            afterSequence: checkpoint.sequence,
            onTaskViewsReady: (publish) => {
              publish([taskId]);
              reader.connects++;
            },
            onResyncRequired: (resync) => errors.push(resync.reason),
            onError: (error) => errors.push(error.message),
            onEvent: (event) => {
              if (event.taskId !== taskId) return;
              if (event.type === "turn.completed") reader.done = true;
              if (event.type !== "message.delta") return;
              const received = Date.now();
              for (const match of event.payload.delta.matchAll(/(\d+),(\d+);/gu)) {
                reader.order.push(Number(match[1]));
                reader.delays.push(received - Number(match[2]));
              }
              // 强制关闭真实网络连接，让 SDK 自行按已交付序号重连。
              if (drop && reader.order.length >= 400) {
                drop = false;
                disconnect();
              }
            },
          }),
        );
      }
      await expect.poll(() => readers.every((r) => r.connects > 0), { timeout: 5000 }).toBe(true);
      await client.submitTask(projectId, {
        type: "acp-prompt",
        engine,
        taskId,
        input: prompt("三端增量测量"),
      });
      await expect.poll(() => readers.every((r) => r.done), { timeout: 15000 }).toBe(true);
      expect(errors).toEqual([]);
      expect(readers.map((reader) => reader.connects)).toEqual([1, 1, 2]);
      const order = Array.from({ length: 2000 }, (_, n) => n);
      for (const reader of readers) expect(reader.order).toEqual(order);
      // 断线窗口单独报告，避免掩盖在线客户端交互延迟。
      const metrics = (await client.getPerformanceMetrics()).projects.find(
        (p) => p.projectId === projectId,
      );
      expect(metrics).toMatchObject({ activeClients: 3, slowClientDisconnects: 0 });
      const delays = readers.map(({ delays }) => {
        delays.sort((a, b) => a - b);
        return { p50: delays[999], p95: delays[1899], p99: delays[1979] };
      });
      console.info("DAEMON_STREAM", JSON.stringify({ engine, delays, metrics }));
    } finally {
      for (const close of unsubscribe) close();
      await Promise.all(readers.map((r) => r.app.close()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
