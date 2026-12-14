import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchCodexSession } from "./codex-session-routing.js";
import type { AcpConnection } from "./connection.js";

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "codex-path-"));
  const database = join(cwd, "state_5.sqlite");
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT NOT NULL)");
  const command = { command: "codex-acp", args: [], cwd, env: { CODEX_HOME: cwd } };
  const entry = async (home: string, valid = true, archived = false) => {
    const id = randomUUID();
    const folder = archived ? "archived_sessions" : join("sessions", "2026", "12", "14");
    const file = join(folder, "rollout-2026-12-14T14-36-11-" + id + ".jsonl");
    const old = join(home, file);
    const stable = join(cwd, file);
    await mkdir(join(cwd, folder), { recursive: true });
    await writeFile(
      stable,
      JSON.stringify({ type: "session_meta", payload: { id: valid ? id : randomUUID() } }) + "\n",
    );
    db.prepare("INSERT INTO threads VALUES(?,?)").run(id, old);
    return {
      id,
      old,
      stable,
      path: () =>
        db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(id)?.["rollout_path"],
    };
  };
  return {
    command,
    entry,
    close: async () => {
      db.close();
      await rm(cwd, { recursive: true, force: true });
    },
  };
}

it("旧版临时目录已删除时只修复指定会话，忽略文件缺失、身份不符和其他目录", async () => {
  const { command, entry, close } = await fixture();
  try {
    const home = join(command.cwd, "codexly-route-aB3456");
    const current = await entry(home);
    const other = await entry(home);
    const wrong = await entry(home, false);
    const missing = await entry(home);
    await rm(missing.stable);
    const unrelated = await entry(join(command.cwd, "another-app"));
    const handle = await launchCodexSession(command, {}, (spec) => {
      expect(spec).toBe(command);
      return Promise.resolve({ connection: {} as AcpConnection, close: () => Promise.resolve() });
    });
    await handle.connection.prepareSession?.(current.id);
    await handle.connection.prepareSession?.(current.id);
    expect(current.path()).toBe(current.stable);
    expect(other.path()).toBe(other.old);
    for (const item of [wrong, missing, unrelated]) {
      await handle.connection.prepareSession?.(item.id);
      expect(item.path()).toBe(item.old);
    }
    await handle.close();
  } finally {
    await close();
  }
});

it("跨供应商关闭连接时修复派生线程，保留其他连接的索引并清理临时凭据", async () => {
  const { command, entry, close } = await fixture();
  try {
    await writeFile(
      join(command.cwd, "config.toml"),
      'model_provider="relay"\n[model_providers.relay]\nname="relay"\nbase_url="https://new.example/v1"\nexperimental_bearer_token="test-key"',
    );
    let isolated = "";
    const handle = await launchCodexSession(command, { previous: "openai" }, (spec) => {
      isolated = spec.env?.["CODEX_HOME"] ?? "";
      return Promise.resolve({ connection: {} as AcpConnection, close: () => Promise.resolve() });
    });
    const child = await entry(isolated);
    const archived = await entry(isolated, true, true);
    expect((await stat(archived.old)).isFile()).toBe(true);
    const other = await entry(join(command.cwd, "codexly-route-aB3456"));
    await handle.close();
    expect(child.path()).toBe(child.stable);
    expect(archived.path()).toBe(archived.stable);
    expect((await stat(archived.stable)).isFile()).toBe(true);
    expect(other.path()).toBe(other.old);
    await expect(stat(isolated)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await close();
  }
});
