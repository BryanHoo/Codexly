import { createHash } from "node:crypto";
import preferences from "../packages/protocol/src/application-preferences-sql.json" with { type: "json" };
import { legacyDatabase } from "./sqlite-fixture.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test } from "vitest";
import { createRustWebServer } from "./rust-web-server.js";

test("旧 Node 队列、附件与偏好经 Rust HTTP 导入后，编辑屏障和修改跨重启保留", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-升级-"));
  try {
    // 取自旧版 Node 仓储的隔离样本，固定引用、正文与文件队列的磁盘布局。
    const taskId = "task-realtime";
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const key = digest(taskId);
    const base = join(root, "engines", "acp");
    const history = join(base, "history", "task-attachments");
    const content = "旧版正文";
    const blobKey = digest(content);
    const attachment = {
      id: "history-4e8c42254a20fd57f6398c1d83051aeed88569b8f472022d3b74f3afa7ae5da1",
      kind: "text",
      mediaType: "text/plain",
      name: "资料.txt",
      size: 12,
    };
    const attachments = [{ id: attachment.id }];
    const blobs = join(history, "blobs", key);
    const references = join(history, "references", key);
    const queues = join(base, "queues");
    for (const path of [blobs, references, queues]) await mkdir(path, { recursive: true });
    await writeFile(join(blobs, blobKey), content);
    await writeFile(
      join(references, digest(attachment.id)),
      JSON.stringify({ attachment, blobKey, schemaVersion: 1 }),
    );
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQ0AAAAASUVORK5CYII=",
      "base64",
    );
    const pictureKey = createHash("sha256").update(png).digest("hex");
    const picture = {
      kind: "image",
      mediaType: "image/png",
      name: "截图.command",
      size: png.length,
    };
    const pictureId =
      "history-" +
      digest(
        JSON.stringify([
          taskId,
          picture.kind,
          picture.mediaType,
          picture.name,
          picture.size,
          pictureKey,
        ]),
      );
    await writeFile(join(blobs, pictureKey), png);
    await writeFile(
      join(references, digest(pictureId)),
      JSON.stringify({
        attachment: { ...picture, id: pictureId },
        blobKey: pictureKey,
        schemaVersion: 1,
      }),
    );
    const prompt = (text: string) => ({
      type: "prompt",
      text,
      skills: [],
      attachments: text === "editing" ? attachments : [],
    });
    // 同一条消息在 Web 与桌面均存在，合并时须去重，且桌面独有的草稿排在最后。
    await writeFile(
      join(queues, key),
      JSON.stringify(
        ["queued", "desktop"].map((id) => ({
          id,
          taskId,
          projectId: "p",
          clientUserMessageId: "client-" + id,
          status: "queued",
          input: prompt(id === "desktop" ? "桌面草稿" : id),
        })),
      ),
    );
    const db = legacyDatabase(join(root, "state.sqlite3"));
    try {
      db.prepare("INSERT INTO managed_projects VALUES('p','升级',?,'2026-07-23',0)").run(root);
      db.prepare(
        "INSERT INTO managed_tasks VALUES(?,'p','历史',?,'codex','fixture-existing',1,0,0,'idle')",
      ).run(taskId, root);
      db.exec(preferences.schema);
      db.prepare(preferences.write).run(
        JSON.stringify({
          ...preferences.defaults,
          taskTitlePrompt: "旧标题规则",
          followUpBehavior: "steer",
        }),
      );
      const insert = db.prepare(
        "INSERT INTO task_queue VALUES('p',?,?,?,?,?,?,datetime('now'),NULL)",
      );
      for (const [position, status] of ["editing", "queued"].entries())
        insert.run(
          taskId,
          status,
          "client-" + status,
          JSON.stringify(prompt(status)),
          status,
          position,
        );
    } finally {
      db.close();
    }
    const record = join(root, "opened");
    if (process.platform !== "win32") {
      // 替换最后一步系统打开，保留真实的授权、历史引用校验、导出和 HTTP 幂等路径。
      await writeFile(
        join(root, process.platform === "darwin" ? "open" : "xdg-open"),
        '#!/bin/sh\nprintf "%s\\n" "$1" >> "$RECORD"\n',
        { mode: 0o755 },
      );
    }
    for (const first of [true, false]) {
      const server = createRustWebServer(
        {
          staticRoot: join(root, "web"),
          workspaceRoots: [root],
          ...(!first && { allowedHosts: ["proxy.example.com"] }),
        },
        root,
        { ...process.env, PATH: root + delimiter + (process.env["PATH"] ?? ""), RECORD: record },
      );
      try {
        const origin = await server.listen({ host: "127.0.0.1", port: 0 });
        const access = await fetch(origin + "/v1/access");
        expect(await access.json()).toEqual({ authenticated: true, mode: "local", version: 1 });
        expect(access.headers.get("x-codexly-file-access")).toBe(first ? null : "remote");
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
        if (process.platform !== "win32") {
          for (const id of [attachment.id, pictureId]) {
            const open = () =>
              fetch(task + "/attachments/" + id + "/open", {
                method: "POST",
                headers: { "content-type": "application/json", "idempotency-key": "open-original" },
                body: "{}",
              });
            if (first) {
              for (const response of await Promise.all([open(), open()])) {
                expect(response.status, await response.clone().text()).toBe(200);
                expect(await response.json()).toEqual({ attachmentId: id, status: "opened" });
              }
            } else {
              expect((await open()).status).toBe(400);
            }
          }
          // 同键并发打开只交付一次；媒体扩展名由宿主确定，不采用记录中的原始文件名。
          const opened = (await readFile(record, "utf8")).trim().split("\n");
          expect(opened).toHaveLength(2);
          expect(opened[0]).toMatch(/[/\\][0-9a-f]{64}\.txt$/u);
          expect(opened[1]).toMatch(/[/\\][0-9a-f]{64}\.png$/u);
          expect(await Promise.all(opened.map((path) => readFile(path)))).toEqual([
            Buffer.from(content),
            png,
          ]);
        }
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
