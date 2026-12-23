import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { binary } from "../src/rust-web-server.js";
import { dirname, join } from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import schema from "../packages/protocol/src/local-catalog-schema.json" with { type: "json" };
import { SQLITE_MIGRATIONS } from "../packages/server/src/sqlite-state-migrations.js";
import { SqliteStateRepository } from "@codexly/server";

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
  return SqliteStateRepository.open(target);
}

it("同目录 v16 旧库保持原样，只有新库执行后续迁移", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-v16-"));
  roots.push(root);
  const legacy = join(root, "state.sqlite3");
  const options = { migrations: SQLITE_MIGRATIONS.filter(({ version }) => version <= 16) };
  const original = await SqliteStateRepository.open(legacy, options);
  await original.close();
  const before = await readFile(legacy);
  const upgraded = await migrate(join(root, "state-v2.sqlite3"), []);
  try {
    expect(await upgraded.diagnose()).toMatchObject({ migrationVersion: 35, integrityCheck: "ok" });
  } finally {
    await upgraded.close();
  }
  expect((await readFile(legacy)).equals(before)).toBe(true);
  const reopened = await SqliteStateRepository.open(legacy, options);
  try {
    expect(await reopened.diagnose()).toMatchObject({ migrationVersion: 16, writable: true });
  } finally {
    await reopened.close();
  }
});

it("merges Windows extended paths with the corresponding Web project", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-windows-path-"));
  roots.push(root);
  const sources = [join(root, "web"), join(root, "desktop")];
  const databases: Database[] = [];
  let repository: SqliteStateRepository | undefined;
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
    expect(await repository.catalog("project.list", undefined)).toHaveLength(1);
  } finally {
    await repository?.close();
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
  const oldWeb = await SqliteStateRepository.open(join(web, "state.sqlite3"));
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
      "Claude 历史",
      "/workspace",
      "claude",
      "claude-session",
      2,
      1,
      0,
      "idle",
    );
  await oldWeb.catalog("project.put", {
    id: "web-project",
    name: "Web",
    path: "/workspace",
    createdAt: "2026-01-01",
  });
  await oldWeb.catalog("task.put", {
    id: "web-task",
    projectId: "web-project",
    title: "Codex 历史",
    cwd: "/workspace",
    provider: "codex",
    sessionId: "codex-session",
    updatedAt: 1,
    pinned: false,
    archived: false,
    status: "idle",
  });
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
  await mkdir(join(web, "engines", "claude"), { recursive: true });
  await writeFile(join(web, "engines", "claude", "history.json"), "history");
  let repository: SqliteStateRepository | undefined;
  try {
    repository = await migrate(target, [web, desktop]);
    expect(
      (await repository.catalog("task.bindings", undefined)).map((task) => task.id).sort(),
    ).toEqual(["desktop-task", "web-task"]);
    expect((await repository.catalog("task.read", { id: "desktop-task" }))?.projectId).toBe(
      "web-project",
    );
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
      await readFile(join(root, ".codexly", "engines", "claude", "history.json"), "utf8"),
    ).toBe("history");
    const external = new Database(target);
    external
      .prepare("INSERT INTO managed_projects VALUES (?,?,?,?,?)")
      .run("external-project", "外部创建", "/external", "2026-01-01", 1);
    external.prepare("UPDATE managed_tasks SET title=? WHERE id=?").run("跨进程修改", "web-task");
    external.close();
    expect((await repository.catalog("task.read", { id: "web-task" }))?.title).toBe("跨进程修改");
    expect((await repository.read("external-project"))?.name).toBe("外部创建");
    await repository.catalog("task.remove", { id: "desktop-task" });
    await repository.close();
    repository = await migrate(target, [web, desktop]);
    expect(await repository.catalog("task.read", { id: "desktop-task" })).toBeNull();
    expect(await oldWeb.catalog("task.read", { id: "web-task" })).not.toBeNull();
  } finally {
    await repository?.close();
    await oldWeb.close();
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
          expect((await repository.catalog("project.read", { id }))?.path).toBe(
            index === 4 ? "D:\\Other" : path,
          );
          expect((await repository.catalog("task.read", { id }))?.projectId).toBe(id);
        }
      } finally {
        await repository.close();
      }
    }
  },
);

it("从 v14 恢复缺失的设置列，再完成项目来源迁移", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-v14-"));
  roots.push(root);
  const legacy = join(root, "state.sqlite3");
  const original = await SqliteStateRepository.open(legacy, {
    migrations: SQLITE_MIGRATIONS.filter(({ version }) => version <= 14),
  });
  await original.close();
  const seed = new Database(legacy);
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
  // 当前 Worker 的预编译语句依赖 v31 的列，直接执行冻结 SQL 构造真实的 v25。
  const db = new Database(target);
  try {
    db.exec(
      "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT",
    );
    for (const { version, name, sql } of SQLITE_MIGRATIONS.slice(0, 25)) {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations VALUES(?,?,datetime('now'))").run(version, name);
    }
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
