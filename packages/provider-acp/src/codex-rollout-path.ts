import { open, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

type Scope = { sessionId: string } | { home: string };

// 只接受 Codexly 的旧临时目录及 Codex 的固定层级，不能从数据库拼接任意相对路径。
const rollout =
  /[\\/](codexly-route-[a-zA-Z0-9]{6})[\\/]((?:sessions[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}|archived_sessions)[\\/]rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([a-f0-9-]{36})\.jsonl)$/u;

async function matchesSession(path: string, id: string) {
  const file = await open(path, "r");
  try {
    // 首条元数据可能包含很长的指令。只读取包含线程身份的前缀。
    const prefix = Buffer.alloc(1024);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    const first = prefix.toString("utf8", 0, bytesRead).split("\n", 1)[0] ?? "";
    const meta = /"type"\s*:\s*"session_meta"\s*,\s*"payload"\s*:\s*\{([^{}]*)/u.exec(first);
    return /"(?:session_id|id)"\s*:\s*"([^"]+)"/u.exec(meta?.[1] ?? "")?.[1] === id;
  } finally {
    await file.close();
  }
}

/** 只在冷恢复时按主键查一条，隔离进程退出时仅收回本次目录下的路径。 */
export async function repairCodexRollouts(directory: string, database: string, scope: Scope) {
  if (!(await stat(database).catch(() => undefined))?.isFile()) return;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(database, { readOnly: true });
  const name = "home" in scope ? basename(scope.home) : undefined;
  let rows;
  try {
    const select = "SELECT id, rollout_path FROM threads WHERE ";
    rows =
      "sessionId" in scope
        ? db.prepare(select + "id=?").all(scope.sessionId)
        : db.prepare(select + "instr(rollout_path,?)>0").all(basename(scope.home));
  } catch {
    // 原生版本可能使用其他索引结构，不尝试升级或重建原生库。
    return;
  } finally {
    db.close();
  }
  for (const { id, rollout_path: path } of rows) {
    if (typeof id !== "string" || typeof path !== "string" || !isAbsolute(path)) continue;
    const match = rollout.exec(path);
    if (!match?.[2] || match[3] !== id || (name && match[1] !== name)) continue;
    const stable = join(directory, match[2]);
    if (!(await matchesSession(stable, id).catch(() => false))) continue;
    // 文件校验期间其他进程可能已归档或修复同一会话，保留它的更新。
    const writer = new DatabaseSync(database);
    try {
      writer
        .prepare("UPDATE threads SET rollout_path=? WHERE id=? AND rollout_path=?")
        .run(stable, id, path);
    } finally {
      writer.close();
    }
  }
}
