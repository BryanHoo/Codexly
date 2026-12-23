import { createRustWebServer } from "./rust-web-server.js";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ApplicationPreferencesService } from "@codexly/core";
import type { TaskSearchPage, SearchOccurrencesPage } from "@codexly/protocol";
import { LocalProjectRepository, SqliteStateRepository } from "@codexly/server";
import { temporaryDirectories } from "./cli-command.test-support.js";

it("Rust HTTP / SQLite 使用共享 ACP，Codex 离线不阻断 Claude 聊天、搜索和重启恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-acp-start-"));
  temporaryDirectories.push(root);
  let store = await SqliteStateRepository.open(join(root, "state-v2.sqlite3"));
  const project = await new LocalProjectRepository(store, store).register({
    name: "Claude 项目",
    roots: [{ path: root }],
    idempotencyKey: "project",
  });
  await new ApplicationPreferencesService(store, () => Promise.resolve(undefined)).patch({
    defaultAgent: "claude",
    defaultModel: "model-a",
  });
  const offline = join(root, "codex-offline");
  const restore = join(root, "claude-restore");
  const launches = join(root, "launches");
  const loaded = join(root, "loaded");
  const readLines = async (path: string) =>
    (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean);
  await writeFile(offline, "");
  let address: string | undefined;
  const request = async (path: string, payload?: unknown) => {
    const response = await fetch(
      `${address ?? ""}${path}`,
      payload === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
            body: JSON.stringify(payload),
          },
    );
    const body: unknown = await response.json();
    expect(response.ok, JSON.stringify({ path, body })).toBe(true);
    return body;
  };
  const start = async () => {
    const app = createRustWebServer(
      { staticRoot: join(root, "web"), workspaceRoots: [root] },
      root,
      { ...process.env, CODEXLY_FIXTURE_CONTROL: root },
      fileURLToPath(new URL("../tests/fixtures/fake-acp-host.mjs", import.meta.url)),
    );
    address = await app.listen({ host: "127.0.0.1", port: 0 });
    return {
      stop: async () => {
        await app.close();
        await store.close();
      },
    };
  };
  let running = await start(),
    historyPath = "";
  try {
    await vi.waitFor(() => {
      expect(address).toBeDefined();
    });
    expect(await readLines(launches)).toEqual([]);
    const created = (await request(`/v1/projects/${project.id}/tasks`, { engine: "claude" })) as {
      task: { id: string };
    };
    await store.catalog("task.patch", { id: created.task.id, title: "保留手动标题" });
    historyPath = `/v1/projects/${project.id}/tasks/${created.task.id}`;
    await request(`/v1/projects/${project.id}/submissions`, {
      type: "acp-prompt",
      taskId: created.task.id,
      input: { type: "prompt", text: "hello", attachments: [], skills: [] },
    });
    // HTTP 提交仅确认受理；等待异步队列和落盘完成，不能把默认 1 秒轮询期限当成执行预算。
    await vi.waitFor(
      async () => {
        expect(await request(historyPath)).toMatchObject({
          snapshot: {
            runtime: "acp",
            engine: "claude",
            turns: [expect.objectContaining({ status: "completed" })],
          },
        });
      },
      { timeout: 10_000 },
    );
    await vi.waitFor(
      async () => {
        expect((await store.catalog("task.read", { id: created.task.id }))?.status).toBe("idle");
      },
      { timeout: 10_000 },
    );
    const hits = (await request(
      "/v1/search/tasks?query=hello&kind=history&archived=false",
    )) as TaskSearchPage;
    expect(hits.data[0]?.task).toMatchObject({ id: created.task.id, engine: "claude" });
    expect(
      ((await request(`${historyPath}/search-occurrences?query=hello`)) as SearchOccurrencesPage)
        .data[0]?.turnId,
    ).toBeTypeOf("string");
    expect((await readLines(launches)).every((engine) => engine === "claude")).toBe(true);
    expect((await fetch(`${address ?? ""}/v1/acp/agents/codex`)).ok).toBe(false);
    expect(await request(historyPath)).toMatchObject({ snapshot: { engine: "claude" } });
    await rm(offline);
    expect(await request("/v1/acp/agents/codex/defaults")).toMatchObject({
      configOptions: [expect.objectContaining({ id: "model" })],
    });
    const codexTask = (await request(`/v1/projects/${project.id}/tasks`, { engine: "codex" })) as {
      task: { id: string };
    };
    await store.catalog("task.patch", {
      id: codexTask.task.id,
      sessionId: "external-codex-history",
    });
    // 尚无本地投影的离线引擎必须明确报不可用，不能把旧 SDK 当作回退搜索源。
    await running.stop();
    store = await SqliteStateRepository.open(join(root, "state-v2.sqlite3"));
    address = undefined;
    await writeFile(offline, "");
    await writeFile(launches, "");
    await writeFile(loaded, "");
    // 首屏与本地搜索必须在原生会话恢复前完成，启动后台恢复本身符合当前 ACP 契约。
    await writeFile(restore, "");
    running = await start();
    await vi.waitFor(() => {
      expect(address).toBeDefined();
    });
    expect(await request(historyPath)).toMatchObject({
      snapshot: {
        runtime: "acp",
        engine: "claude",
        writeAccess: "checking",
        turns: [expect.objectContaining({ status: "completed" })],
      },
    });
    await vi.waitFor(async () => {
      expect(await readLines(launches)).toEqual(["claude"]);
    });
    expect(
      await request("/v1/search/tasks?query=hello&kind=history&archived=false&engines=claude"),
    ).toMatchObject({ data: [{ task: { engine: "claude" } }] });
    expect(await readLines(launches)).toEqual(["claude"]);
    expect(
      await request(
        "/v1/search/tasks?query=hello&kind=history&archived=false&engines=codex,claude",
      ),
    ).toMatchObject({ data: [{ task: { engine: "claude" } }], unavailableEngines: ["codex"] });
    expect(await readLines(loaded)).toEqual([]);
    await rm(restore);
    const binding = await store.catalog("task.read", { id: created.task.id });
    await vi.waitFor(
      async () => {
        expect(await readLines(loaded)).toEqual([binding?.sessionId]);
      },
      { timeout: 10_000 },
    );
  } finally {
    await rm(restore, { force: true });
    await running.stop();
  }
});
