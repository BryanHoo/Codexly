import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { legacyDatabase } from "./sqlite-fixture.js";
import { createRustWebServer, registerFixtureAgents } from "./rust-web-server.js";

async function fixture(idleTimeoutMs = 3000) {
  const root = await mkdtemp(join(tmpdir(), "queue-upgrade-"));
  registerFixtureAgents(root);
  const db = legacyDatabase(join(root, "state.sqlite3"));
  for (const id of ["t", "other"])
    db.prepare(
      "INSERT INTO managed_tasks VALUES(?,NULL,'legacy',?,'codex',NULL,1000,0,0,'idle')",
    ).run(id, root);
  const app = createRustWebServer(
    { staticRoot: join(root, "web"), standaloneCwd: root, idleTimeoutMs },
    root,
    {
      ...process.env,
      TMPDIR: root,
      TEMP: root,
      TMP: root,
    },
  );
  const queue = (id: string, attachment?: string) => {
    const input = {
      type: "prompt",
      text: id,
      skills: [],
      attachments: attachment ? [{ id: attachment }] : [],
    };
    db.prepare(
      "INSERT INTO task_queue VALUES('temporary','t',?,?,?,'queued',(SELECT count(*) FROM task_queue),datetime('now'),NULL)",
    ).run(id, id, JSON.stringify(input));
  };
  const listen = async () =>
    (await app.listen({ host: "127.0.0.1", port: 0 })) + "/v1/temporary/tasks/t";
  const close = async () => {
    await app.close();
    db.close();
    await rm(root, { force: true, recursive: true });
  };
  return { root, db, queue, listen, app, close };
}
function start(url: string, queuedSubmissionId: string) {
  return fetch(url + "/queue/start", {
    method: "POST",
    headers: {
      connection: "close",
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({ queuedSubmissionId }),
  });
}

test("0.68.0 Web 升级后保留未知状态、完成回执和已转交的首发任务", async () => {
  const f = await fixture();
  try {
    const input = {
      engine: "codex" as const,
      input: { attachments: [], skills: [], text: "旧消息", type: "prompt" },
      taskId: "t",
      type: "acp-prompt",
    };
    const fingerprint = JSON.stringify(input);
    const result = {
      taskId: "t",
      checkpoint: { sessionId: "old", sequence: 3 },
      turn: {
        id: "old-turn",
        status: "completed" as const,
        items: [],
        error: null,
        startedAt: null,
        completedAt: null,
      },
    };
    const insert = f.db.prepare(
      "INSERT INTO task_submissions(project_id,submission_key,record_json,completed,updated_at) VALUES('temporary',?,?,?,?)",
    );
    insert.run("pending", JSON.stringify({ fingerprint, stage: "starting" }), 0, Date.now());
    insert.run("done", JSON.stringify({ fingerprint, stage: "completed", result }), 1, Date.now());
    const first = {
      engine: input.engine,
      initialConfig: null,
      input: input.input,
      type: input.type,
    };
    const original = {
      fingerprint: JSON.stringify(first),
      stage: "ready" as const,
      task: {
        id: "other",
        projectId: "temporary",
        title: "legacy",
        pinned: false,
        updatedAt: "2026-12-01T00:00:00Z",
      },
    };
    // 旧 Worker 转交完成后，源键保持 starting，新键指向同一任务且可继续投递。
    const retry = { ...first, recoveryKey: "original" };
    insert.run("original", JSON.stringify({ ...original, stage: "starting" }), 0, Date.now());
    insert.run(
      "ready",
      JSON.stringify({ ...original, fingerprint: JSON.stringify(retry) }),
      0,
      Date.now(),
    );
    f.db.exec(`CREATE TABLE acp_submission_intents (
      project_id TEXT NOT NULL, submission_key TEXT NOT NULL, engine TEXT NOT NULL, workspace_path TEXT,
      PRIMARY KEY(project_id,submission_key),
      FOREIGN KEY(project_id,submission_key) REFERENCES task_submissions(project_id,submission_key) ON DELETE CASCADE
    );
    INSERT INTO acp_submission_intents VALUES ('temporary','original','codex',NULL),('temporary','ready','codex',NULL);`);
    let turnId: string | undefined;
    for (let i = 0; i < 2; i++) {
      const url = (await f.listen()).replace("/tasks/t", "/submissions");
      const submit = (key: string, body: object = input) =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": key },
          body: JSON.stringify(body),
        });
      const pending = await submit("pending");
      expect(pending.status).toBe(409);
      expect(await pending.json()).toMatchObject({ code: "SUBMISSION_OUTCOME_UNKNOWN" });
      const replay = await submit("done");
      expect(replay.status).toBe(201);
      expect(await replay.json()).toEqual(result);
      const changed = await submit("done", { ...input, taskId: "other" });
      expect(await changed.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      const superseded = await submit("original", first);
      expect(await superseded.json()).toMatchObject({ code: "SUBMISSION_OUTCOME_UNKNOWN" });
      const ready = await submit("ready", retry);
      expect(ready.status, await ready.clone().text()).toBe(201);
      const accepted = (await ready.json()) as { taskId: string; turn: { id: string } };
      expect(accepted.taskId).toBe("other");
      turnId ??= accepted.turn.id;
      expect(turnId).toBeTruthy();
      expect(accepted.turn.id).toBe(turnId);
      await f.app.close();
    }
  } finally {
    await f.close();
  }
});

test("旧队列 starting 不会无限保活，后台休眠前后重试都报告未知结果并保留记录", async () => {
  const f = await fixture(350);
  try {
    f.queue("pending");
    f.db.exec(`UPDATE task_queue SET execution_json='{"state":"starting"}' WHERE id='pending'`);
    const url = await f.listen();
    for (let i = 0; i < 2; i++) {
      if (i === 1) {
        await expect
          .poll(
            () =>
              stat(join(f.root, ".daemon-endpoint")).then(
                () => true,
                () => false,
              ),
            { timeout: 2500 },
          )
          .toBe(false);
      }
      const response = await start(url, "pending");
      expect(await response.json()).toMatchObject({
        code: "SUBMISSION_OUTCOME_UNKNOWN",
        retryable: false,
      });
      expect(response.status).toBe(409);
    }
    expect(await (await fetch(url + "/queue")).json()).toMatchObject({ data: [{ id: "pending" }] });
  } finally {
    await f.close();
  }
});

test("旧队列恢复残留 UUID 正文，缺失附件不影响其他条目或导致无附件发送", async () => {
  const f = await fixture();
  try {
    const id = randomUUID(),
      missing = randomUUID();
    const legacy = join(f.root, "codexly-attachments-" + randomUUID());
    await mkdir(legacy);
    await writeFile(join(legacy, Buffer.from(id).toString("base64url") + ".txt"), "历史正文");
    f.queue("plain");
    f.queue("saved", id);
    f.queue("missing", missing);
    let url = await f.listen();
    const page = await fetch(url + "/queue");
    expect(page.status, await page.clone().text()).toBe(200);
    const body: unknown = await page.json();
    expect(body).toMatchObject({
      data: [
        { text: "plain", attachments: [] },
        { text: "saved", attachments: [{ id, kind: "text" }] },
        { text: "missing", attachments: [{ id: missing, size: 0 }] },
      ],
    });
    await f.app.close();
    await rm(legacy, { recursive: true });
    url = await f.listen();
    expect(await (await fetch(url + "/attachments/" + id)).text()).toBe("历史正文");
    expect((await fetch(url.replace(/\/t$/u, "/other") + "/attachments/" + id)).status).toBe(404);
    const failed = await start(url, "missing");
    expect(failed.status).toBe(404);
    expect(await failed.json()).toMatchObject({ code: "ATTACHMENT_NOT_FOUND" });
    expect(await (await fetch(url + "/queue")).json()).toMatchObject({
      data: [{ id: "plain" }, { id: "saved" }, { id: "missing" }],
    });
    const sent = await start(url, "saved");
    expect(sent.status, await sent.clone().text()).toBe(200);
    expect(await sent.json()).toMatchObject({
      queue: { data: [{ id: "plain" }, { id: "missing" }] },
    });
    expect((await fetch(url + "/attachments/" + id)).status).toBe(404);
  } finally {
    await f.close();
  }
});
