import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import schema from "../packages/protocol/src/local-catalog-schema.json" with { type: "json" };
import migrations from "../packages/protocol/src/sqlite-migrations.json" with { type: "json" };

// 只在隔离的空库重建旧版格式。后续升级和故障恢复必须由被测 Rust 进程执行。
export function legacyDatabase(path: string, version = 35) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      PRAGMA busy_timeout=5000;
      BEGIN;
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT`);
    const record = db.prepare("INSERT INTO schema_migrations VALUES(?,?,datetime('now'))");
    for (const entry of migrations.slice(0, version)) {
      db.exec(entry.sql?.join("\n") ?? schema.sql);
      if (entry.version === 15) db.exec("INSERT INTO project_source_migration VALUES(1,0,0)");
      record.run(entry.version, entry.name);
    }
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function seedProject(db: DatabaseSync, name: string, directory: string) {
  const path = realpathSync(directory);
  const id = "project-" + randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare(schema.putProjectSql).run(id, name, path, createdAt);
  return {
    id,
    name,
    createdAt,
    roots: [{ id: createHash("sha256").update(path).digest("hex").slice(0, 32), path }],
  };
}

export function readTask(db: DatabaseSync, id: string) {
  // 移除项目只隐藏目录。按两端共同使用的可见性视图检查，不能要求物理删除历史。
  return db
    .prepare(
      `SELECT id, project_id AS projectId, title, cwd, status, session_id AS sessionId,
      updated_at AS updatedAt, preview FROM visible_project_tasks
      LEFT JOIN managed_task_previews ON task_id=id WHERE id=?`,
    )
    .get(id);
}
