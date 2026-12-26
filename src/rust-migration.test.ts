import { FileTaskQueueRepository } from "../packages/core/src/file-task-queue.js";
import { HistoricalTaskAttachments } from "../packages/core/src/task-attachments.js";
import { SqliteStateRepository } from "@codexly/server";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createRustWebServer } from "./rust-web-server.js";

test("旧 Node 队列、附件与偏好经 Rust HTTP 导入后，编辑屏障和修改跨重启保留", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-升级-"));
  try {
    // 用旧仓储写入 task_queue，关闭连接后仅通过公开 HTTP 接口验收迁移结果。
    const taskId = "task-realtime";
    const projectId = "p";
    const history = new HistoricalTaskAttachments(
      join(root, "engines", "acp", "history", "task-attachments"),
    );
    const [attachment] = await history.prepare(taskId, {
      text: "",
      images: [],
      files: [],
      skills: [],
      textAttachments: [{ name: "资料.txt", text: "旧版正文" }],
    });
    if (!attachment) throw new Error("附件缺失");
    const attachments = [{ id: attachment.id }];
    const desktop = new FileTaskQueueRepository(join(root, "engines", "acp", "queues"));
    const store = await SqliteStateRepository.open(join(root, "state.sqlite3"));
    try {
      await store.catalog("project.put", {
        id: projectId,
        name: "升级",
        path: root,
        createdAt: "2026-07-23T00:00:00.000Z",
      });
      await store.catalog("task.put", {
        id: taskId,
        projectId,
        title: "历史",
        cwd: root,
        provider: "codex",
        sessionId: "fixture-existing",
        updatedAt: 1,
        pinned: false,
        archived: false,
        status: "idle",
      });
      await store.catalog("app.preferences.patch", {
        baseline: {
          defaultAgent: "codex",
          defaultModel: null,
          commitMessagePrompt: "",
          taskTitlePrompt: "旧标题规则",
          promptOptimizationPrompt: "",
          defaultOpenAppId: null,
          followUpBehavior: "queue",
          pet: { enabled: false, selectedPetId: null },
        },
        changes: { followUpBehavior: "steer" },
      });
      for (const status of ["editing", "queued"] as const) {
        const record = await store.addQueue({
          projectId,
          taskId,
          status,
          id: status,
          clientUserMessageId: "client-" + status,
          input: {
            type: "prompt",
            text: status,
            skills: [],
            attachments: status === "editing" ? attachments : [],
          },
        });
        // 两端都有的记录只导入一次，桌面独有的消息排在旧 Web 队列后。
        if (status === "queued") {
          await desktop.addQueue(record);
          await desktop.addQueue({
            ...record,
            id: "desktop",
            clientUserMessageId: "client-desktop",
            input: { ...record.input, text: "桌面草稿" },
          });
        }
      }
    } finally {
      await store.close();
    }
    for (const first of [true, false]) {
      const server = createRustWebServer(
        { staticRoot: join(root, "web"), workspaceRoots: [root] },
        root,
        process.env,
      );
      try {
        const origin = await server.listen({ host: "127.0.0.1", port: 0 });
        const task = origin + "/v1/projects/p/tasks/" + taskId;
        const queue = task + "/queue";
        expect(await (await fetch(origin + "/v1/application-preferences")).json()).toMatchObject({
          taskTitlePrompt: "旧标题规则",
          followUpBehavior: "steer",
        });
        const read = async (): Promise<unknown> => (await fetch(queue)).json();
        const expected = {
          data: [
            { id: "editing", text: "editing", status: "editing", attachments },
            { id: "queued", text: first ? "queued" : "已修改", status: "queued" },
            { id: "desktop", text: "桌面草稿", status: "queued" },
          ],
        };
        for (const result of await Promise.all([read(), read()]))
          expect(result).toMatchObject(expected);
        const url = task + "/attachments/" + attachment.id;
        const part = await fetch(url, { headers: { range: "bytes=3-8" } });
        expect(part.status).toBe(206);
        expect(part.headers.get("content-range")).toBe("bytes 3-8/12");
        expect(part.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(await part.text()).toBe("版正");
        const file = await fetch(url);
        expect(part.headers.get("etag")).toBe(file.headers.get("etag"));
        const tag = file.headers.get("etag");
        if (!tag) throw new Error("缺少附件 ETag");
        expect(
          (await fetch(url, { headers: { range: "bytes=0-2", "if-none-match": tag } })).status,
        ).toBe(304);
        expect((await fetch(url, { headers: { range: "bytes=12-" } })).status).toBe(416);
        expect(file.status).toBe(200);
        expect(await file.text()).toBe("旧版正文");
        if (first) {
          // 迁自 54221af6^ persistent-task-queue.test.ts，保存后项不能跳过正在编辑的队首。
          const edited = await fetch(queue + "/queued", {
            method: "PUT",
            headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
            body: JSON.stringify({
              status: "queued",
              input: { type: "prompt", skills: [], attachments: [], text: "已修改" },
            }),
          });
          expect(edited.status, await edited.text()).toBe(200);
        } else {
          const blocked = await fetch(queue + "/start", {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
            body: JSON.stringify({ queuedSubmissionId: "queued" }),
          });
          expect(blocked.status).toBe(409);
          expect(await read()).toMatchObject(expected);
        }
      } finally {
        await server.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
