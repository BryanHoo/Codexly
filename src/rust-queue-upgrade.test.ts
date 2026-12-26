import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { SqliteStateRepository } from "@codexly/server";
import { createRustWebServer, registerFixtureAgents } from "./rust-web-server.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "queue-upgrade-"));
  registerFixtureAgents(root);
  const store = await SqliteStateRepository.open(join(root, "state.sqlite3"));
  for (const id of ["t", "other"])
    await store.catalog("task.put", {
      id,
      projectId: null,
      title: "legacy",
      cwd: root,
      provider: "codex",
      sessionId: null,
      updatedAt: 1000,
      pinned: false,
      archived: false,
      status: "idle",
    });
  const app = createRustWebServer({ staticRoot: join(root, "web"), standaloneCwd: root }, root, {
    ...process.env,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
  });
  const queue = async (id: string, attachment?: string) =>
    store.addQueue({
      projectId: "temporary",
      taskId: "t",
      clientUserMessageId: id,
      id,
      status: "queued",
      input: {
        type: "prompt",
        text: id,
        skills: [],
        attachments: attachment ? [{ id: attachment }] : [],
      },
    });
  const listen = async () =>
    (await app.listen({ host: "127.0.0.1", port: 0 })) + "/v1/temporary/tasks/t";
  const close = async () => {
    await app.close();
    await store.close();
    await rm(root, { force: true, recursive: true });
  };
  return { root, store, queue, listen, app, close };
}
function start(url: string, queuedSubmissionId: string) {
  return fetch(url + "/queue/start", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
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
    await f.store.writeSubmission("temporary", "pending", { fingerprint, stage: "starting" });
    await f.store.writeSubmission("temporary", "done", { fingerprint, stage: "completed", result });
    const first = {
      engine: input.engine,
      initialConfig: null,
      input: input.input,
      type: input.type,
    };
    const intent = { engine: input.engine, workspacePath: null };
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
    await f.store.writeAcpSubmission("temporary", "original", original, intent);
    const retry = { ...first, recoveryKey: "original" };
    await f.store.recoverAcpSubmission(
      "temporary",
      "original",
      "ready",
      JSON.stringify(retry),
      intent,
    );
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

test("旧队列 starting 重试必须报告未知结果并保留记录", async () => {
  const f = await fixture();
  try {
    const entry = await f.queue("pending");
    expect(await f.store.setQueueExecution(entry, { state: "starting" })).toBe(true);
    const url = await f.listen();
    for (let i = 0; i < 2; i++) {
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
    await f.queue("plain");
    await f.queue("saved", id);
    await f.queue("missing", missing);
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
