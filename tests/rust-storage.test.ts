import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodexlyClient } from "@codexly/client";
import { createHash } from "node:crypto";
import { binary, createRustWebServer, registerFixtureAgents } from "../src/rust-web-server.js";
import { dirname, join } from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import schema from "../packages/protocol/src/local-catalog-schema.json" with { type: "json" };
import { legacyDatabase, readTask } from "../src/sqlite-fixture.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function migrate(target: string, sources: string[]) {
  const { stdout } = await promisify(execFile)(binary, [
    "--doctor-storage",
    dirname(target),
    ...sources,
  ]);
  expect(JSON.parse(stdout)).toEqual({
    busyTimeout: 5000,
    foreignKeys: true,
    integrityCheck: "ok",
    journalMode: "wal",
    migrationVersion: 35,
    synchronous: "full",
    writable: true,
  });
  return new Database(target);
}

it("同目录 v16 旧库保持原样，只有新库执行后续迁移", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-v16-"));
  roots.push(root);
  const legacy = join(root, "state.sqlite3");
  legacyDatabase(legacy, 16).close();
  const before = await readFile(legacy);
  (await migrate(join(root, "state-v2.sqlite3"), [])).close();
  expect((await readFile(legacy)).equals(before)).toBe(true);
  const reopened = new Database(legacy);
  try {
    expect(reopened.prepare("SELECT max(version) AS v FROM schema_migrations").get()).toEqual({
      v: 16,
    });
    reopened.exec("BEGIN IMMEDIATE; ROLLBACK");
  } finally {
    reopened.close();
  }
});

it("merges Windows extended paths with the corresponding Web project", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-windows-path-"));
  roots.push(root);
  const sources = [join(root, "web"), join(root, "desktop")];
  const databases: Database[] = [];
  let repository: Database | undefined;
  try {
    for (const [index, source] of sources.entries()) {
      await mkdir(source);
      const db = new Database(join(source, index === 0 ? "state.sqlite3" : "catalog.sqlite3"));
      databases.push(db);
      db.exec(schema.sql);
      db.prepare("INSERT INTO managed_projects VALUES (?,?,?,?,0)").run(
        `p${String(index)}`,
        "项目",
        index === 0 ? "C:\\Workspace" : "\\\\?\\C:\\Workspace",
        "2026-01-01",
      );
    }
    repository = await migrate(join(root, ".codexly", "state-v2.sqlite3"), sources);
    expect(repository.prepare("SELECT id FROM managed_projects").all()).toHaveLength(1);
  } finally {
    repository?.close();
    for (const db of databases) db.close();
  }
});

it("merges Web and desktop WAL histories once and shares subsequent commits", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-migrate-"));
  roots.push(root);
  const web = join(root, "old-web");
  const desktop = join(root, "old-desktop");
  const target = join(root, ".codexly", "state-v2.sqlite3");
  await mkdir(web);
  await mkdir(desktop);
  const oldWeb = legacyDatabase(join(web, "state.sqlite3"));
  const oldDesktop = new Database(join(desktop, "catalog.sqlite3"));
  oldDesktop.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  oldDesktop.exec(schema.sql);
  oldDesktop
    .prepare("INSERT INTO managed_projects VALUES (?,?,?,?,?)")
    .run("desktop-project", "桌面", "/workspace", "2026-01-01", 0);
  oldDesktop
    .prepare("INSERT INTO managed_tasks VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(
      "desktop-task",
      "desktop-project",
      "fixture 历史",
      "/workspace",
      "acp-fixture",
      "acp-fixture-session",
      2,
      1,
      0,
      "idle",
    );
  oldWeb.exec(`INSERT INTO managed_projects VALUES('web-project','Web','/workspace','2026-01-01',0);
    INSERT INTO managed_tasks VALUES ('web-task','web-project','Codex 历史','/workspace','codex','codex-session',1,0,0,'idle')`);
  await writeFile(join(desktop, "app.json"), '{"version":1,"preferences":{}}');
  await mkdir(join(desktop, "attachments", "desktop-project"), { recursive: true });
  await writeFile(join(desktop, "attachments", "desktop-project", "image.png"), "image");
  await writeFile(
    join(desktop, "agent-settings.json"),
    JSON.stringify({
      version: 1,
      global: {},
      projects: { "desktop-project": { model: "desktop-model" } },
    }),
  );
  await mkdir(join(desktop, "task-settings", "desktop-project"), { recursive: true });
  await writeFile(
    join(desktop, "task-settings", "desktop-project", "desktop-task.json"),
    JSON.stringify({
      version: 1,
      projectId: "desktop-project",
      taskId: "desktop-task",
      settings: {},
    }),
  );
  await mkdir(join(web, "engines", "acp-fixture"), { recursive: true });
  await writeFile(join(web, "engines", "acp-fixture", "history.json"), "history");
  let repository: Database | undefined;
  try {
    repository = await migrate(target, [web, desktop]);
    expect(
      repository
        .prepare("SELECT id FROM managed_tasks ORDER BY id")
        .all()
        .map((task) => task["id"]),
    ).toEqual(["desktop-task", "web-task"]);
    expect(readTask(repository, "desktop-task")?.["projectId"]).toBe("web-project");
    expect(await readFile(join(root, ".codexly", "app.json"), "utf8")).toContain('"version":1');
    expect(
      await readFile(join(root, ".codexly", "attachments", "web-project", "image.png"), "utf8"),
    ).toBe("image");
    const preferences = JSON.parse(
      await readFile(join(root, ".codexly", "agent-settings.json"), "utf8"),
    ) as { projects: Record<string, { model: string }> };
    expect(preferences.projects["web-project"]?.model).toBe("desktop-model");
    expect(
      JSON.parse(
        await readFile(
          join(root, ".codexly", "task-settings", "web-project", "desktop-task.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({ projectId: "web-project" });
    expect(
      await readFile(join(root, ".codexly", "engines", "acp-fixture", "history.json"), "utf8"),
    ).toBe("history");
    const external = new Database(target);
    external
      .prepare("INSERT INTO managed_projects VALUES (?,?,?,?,?)")
      .run("external-project", "外部创建", "/external", "2026-01-01", 1);
    external.prepare("UPDATE managed_tasks SET title=? WHERE id=?").run("跨进程修改", "web-task");
    external.close();
    expect(readTask(repository, "web-task")?.["title"]).toBe("跨进程修改");
    expect(
      repository.prepare("SELECT name FROM managed_projects WHERE id='external-project'").get()?.[
        "name"
      ],
    ).toBe("外部创建");
    repository.exec("DELETE FROM managed_tasks WHERE id='desktop-task'");
    repository.close();
    repository = await migrate(target, [web, desktop]);
    expect(readTask(repository, "desktop-task")).toBeUndefined();
    expect(oldWeb.prepare("SELECT id FROM managed_tasks WHERE id='web-task'").get()).toBeDefined();
  } finally {
    repository?.close();
    oldWeb.close();
    oldDesktop.close();
  }
});

it.each(["state.sqlite3", "catalog.sqlite3"])(
  "preserves distinct Windows projects and task ownership across migration and restart from %s",
  async (filename) => {
    const root = await mkdtemp(join(tmpdir(), "codexly-path-conflict-"));
    roots.push(root);
    const source = join(root, "legacy");
    await mkdir(source);
    const db = new Database(join(source, filename));
    const paths = [
      "C:\\Workspace",
      "\\\\?\\C:\\Workspace",
      "\\\\host\\share",
      "\\\\?\\UNC\\host\\share",
      "\\\\?\\D:\\Other",
    ];
    try {
      db.exec(schema.sql);
      for (const [index, path] of paths.entries()) {
        const id = `p${String(index)}`;
        db.prepare("INSERT INTO managed_projects VALUES (?,?,?,?,?)").run(
          id,
          id,
          path,
          "2026-01-01",
          index,
        );
        db.prepare("INSERT INTO managed_tasks VALUES (?,?,?,?,'codex',?,1,0,0,'idle')").run(
          id,
          id,
          id,
          path,
          id,
        );
      }
    } finally {
      db.close();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const repository = await migrate(join(root, "new", "state-v2.sqlite3"), [source]);
      try {
        for (const [index, path] of paths.entries()) {
          const id = `p${String(index)}`;
          expect(
            repository.prepare("SELECT path FROM managed_projects WHERE id=?").get(id)?.["path"],
          ).toBe(index === 4 ? "D:\\Other" : path);
          expect(readTask(repository, id)?.["projectId"]).toBe(id);
        }
      } finally {
        repository.close();
      }
    }
  },
);

it("从 v14 恢复缺失的设置列，再完成项目来源迁移", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-v14-"));
  roots.push(root);
  const legacy = join(root, "state.sqlite3");
  const seed = legacyDatabase(legacy, 14);
  try {
    seed.exec(`INSERT INTO global_settings(id,approval_policy,approvals_reviewer,model,reasoning_effort,sandbox_mode,updated_at)
      VALUES(1,'untrusted','user','test','high','read-only','2026-01-01');
      ALTER TABLE global_settings DROP COLUMN fast_mode;
      ALTER TABLE global_settings DROP COLUMN commit_message_reasoning_effort;`);
  } finally {
    seed.close();
  }
  await promisify(execFile)(binary, ["--doctor-storage", root]);
  const db = new Database(join(root, "state-v2.sqlite3"), { readOnly: true });
  try {
    expect(
      db.prepare("SELECT completed,recover_unassigned FROM project_source_migration").get(),
    ).toEqual({ completed: 1, recover_unassigned: 1 });
    expect(
      db
        .prepare(
          "SELECT approval_policy,fast_mode,commit_message_reasoning_effort FROM global_settings",
        )
        .get(),
    ).toEqual({
      approval_policy: "on-request",
      fast_mode: 0,
      commit_message_reasoning_effort: "high",
    });
  } finally {
    db.close();
  }
});

it("v26 写入版本记录失败时回滚增列，重启后只升级一次并保留旧队列", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-v25-"));
  roots.push(root);
  const target = join(root, "state-v2.sqlite3");
  const db = legacyDatabase(target, 25);
  try {
    db.exec(`INSERT INTO task_queue VALUES('temporary','t','q','m','{}','editing',0,'2026-01-01');
      CREATE TRIGGER interrupt BEFORE INSERT ON schema_migrations WHEN NEW.version=26
      BEGIN SELECT RAISE(ABORT,'injected interruption'); END;`);
    const start = () => promisify(execFile)(binary, ["--doctor-storage", root]);
    await expect(start()).rejects.toThrow(/injected interruption/u);
    expect(db.prepare("SELECT max(version) AS v FROM schema_migrations").get()).toEqual({ v: 25 });
    expect(
      db
        .prepare("SELECT name FROM pragma_table_info('task_queue') WHERE name='execution_json'")
        .get(),
    ).toBeUndefined();
    db.exec("DROP TRIGGER interrupt");
    await start();
    await start();
    expect(db.prepare("SELECT id,status,execution_json FROM task_queue").all()).toEqual([
      { id: "q", status: "editing", execution_json: null },
    ]);
    expect(db.prepare("SELECT count(*) AS n FROM schema_migrations").get()).toEqual({ n: 35 });
  } finally {
    db.close();
  }
});

async function connect(app: ReturnType<typeof createRustWebServer>) {
  return new CodexlyClient({ baseUrl: await app.listen({ host: "127.0.0.1", port: 0 }) });
}

it("0.74.1 的原序提交回执能跨构建重放，未决提交和改写正文仍被拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-web-receipt-"));
  roots.push(root);
  const app = createRustWebServer({ staticRoot: join(root, "web") }, root);
  const project = "temporary";
  const input = {
    type: "prompt" as const,
    text: "原消息",
    skills: [],
    attachments: [{ id: "consumed" }],
  };
  const request = { type: "acp-prompt", engine: "codex", input, initialConfig: null } as const;
  const turn = {
    id: "accepted",
    status: "completed",
    items: [],
    error: null,
    startedAt: null,
    completedAt: null,
  };
  try {
    const client = await connect(app);
    const sent = await client.startTask(project, { idempotencyKey: "sent" });
    const pending = await client.startTask(project, { idempotencyKey: "pending" });
    await app.close();
    // 旧版联合构建按原 JSON 字段顺序计算摘要。即使原上传已经消费也必须先核实回执。
    const db = new Database(join(root, "state-v2.sqlite3"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.exec("DROP TABLE native_acp_submission_keys");
      const digest = createHash("sha256").update(JSON.stringify(request)).digest("hex");
      const save = db.prepare(
        "INSERT INTO native_acp_submissions(project_id,submission_key,task_id,fingerprint,result_json,updated_at,reserved) VALUES(?,?,?,?,?,?,1)",
      );
      save.run(project, "sent", sent.task.id, digest, JSON.stringify(turn), Date.now());
      save.run(project, "pending", pending.task.id, digest, null, Date.now());
    } finally {
      db.close();
    }
    const sdk = await connect(app);
    const options = { idempotencyKey: "sent" };
    const accepted = { taskId: sent.task.id, turn };
    expect(await sdk.submitTask(project, request, options)).toMatchObject(accepted);
    await expect(
      sdk.submitTask(project, request, { idempotencyKey: "pending" }),
    ).rejects.toMatchObject({ code: "SUBMISSION_OUTCOME_UNKNOWN" });
    await app.close();
    // 已核实的历史摘要应归一化。另一客户端重新排列外层和内层字段也可找回原结果。
    const next = await connect(app);
    const reordered = {
      initialConfig: null,
      engine: request.engine,
      type: request.type,
      input: {
        attachments: input.attachments,
        skills: input.skills,
        type: input.type,
        text: input.text,
      },
    };
    await expect(
      next.submitTask(project, { ...request, input: { ...input, text: "其他正文" } }, options),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await next.submitTask(project, reordered, options)).toMatchObject(accepted);
  } finally {
    await app.close();
  }
});

it("过期和已删任务的回执清理后，断线重试不能重复投递或重建任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-expired-receipt-"));
  roots.push(root);
  registerFixtureAgents(root);
  const app = createRustWebServer({ staticRoot: join(root, "web") }, root);
  const project = "temporary";
  const send = (client: CodexlyClient, idempotencyKey: string) =>
    client.submitTask(
      project,
      {
        type: "acp-prompt",
        engine: "acp-fixture",
        initialConfig: null,
        input: { type: "prompt", text: "仅执行一次", attachments: [], skills: [] },
      },
      { idempotencyKey },
    );
  try {
    const client = await connect(app);
    const completed = async (client: CodexlyClient, key: string) => {
      const { taskId } = await send(client, key);
      await expect
        .poll(async () => (await client.readTask(project, taskId)).snapshot.turns[0]?.status, {
          timeout: 10000,
        })
        .toBe("completed");
      return taskId;
    };
    const { task: empty } = await client.startTask(project, { idempotencyKey: "empty" });
    await client.archiveTask(project, empty.id);
    await client.deleteTask(project, empty.id);
    const expired = await completed(client, "expired");
    const removed = await completed(client, "removed");
    await client.archiveTask(project, removed);
    await client.deleteTask(project, removed);
    await app.close();
    const db = new Database(join(root, "state-v2.sqlite3"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("UPDATE native_acp_submissions SET updated_at=1 WHERE task_id=?").run(expired);
    } finally {
      db.close();
    }
    const next = await connect(app);
    // 新投递触发旧回执清理。在另外一次启动中验证，避免命中进程内应答。
    await completed(next, "new");
    await expect
      .soft(next.startTask(project, { idempotencyKey: "empty" }))
      .rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect(await next.readNavigableTask(project, empty.id)).toEqual({ task: null });
    await expect
      .soft(send(next, "expired"))
      .rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
    await expect
      .soft(send(next, "removed"))
      .rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect((await next.readTask(project, expired)).snapshot.turns).toHaveLength(1);
    expect(await next.readNavigableTask(project, removed)).toEqual({ task: null });
  } finally {
    await app.close();
  }
});
