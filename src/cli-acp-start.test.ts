import preferences from "../packages/protocol/src/application-preferences-sql.json" with { type: "json" };
import { createRustWebServer, registerFixtureAgents } from "./rust-web-server.js";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TaskSearchPage, SearchOccurrencesPage } from "@codexly/protocol";
import { legacyDatabase, readTask, seedProject } from "./sqlite-fixture.js";

it("Rust HTTP / SQLite 使用共享宿主，Codex 离线不阻断其他 Agent 的聊天、搜索和重启恢复", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "codexly-acp-start-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = legacyDatabase(join(root, "state-v2.sqlite3"));
  const project = seedProject(store, "测试项目", root);
  store.exec(preferences.schema);
  store.prepare(preferences.write).run(
    JSON.stringify({
      ...preferences.defaults,
      defaultAgent: "acp-fixture",
      defaultModel: "model-a",
    }),
  );
  registerFixtureAgents(root);
  const offline = join(root, "codex-offline");
  const restore = join(root, "acp-fixture-restore");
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
    );
    address = await app.listen({ host: "127.0.0.1", port: 0 });
    return app;
  };
  let running = await start(),
    historyPath = "";
  try {
    await vi.waitFor(() => {
      expect(address).toBeDefined();
    });
    expect(await readLines(launches)).toEqual([]);
    const created = (await request(`/v1/projects/${project.id}/tasks`, {
      engine: "acp-fixture",
    })) as {
      task: { id: string };
    };
    store
      .prepare("UPDATE managed_tasks SET title=? WHERE id=?")
      .run("保留手动标题", created.task.id);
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
            engine: "acp-fixture",
            turns: [expect.objectContaining({ status: "completed" })],
          },
        });
      },
      { timeout: 10_000 },
    );
    await vi.waitFor(
      () => {
        expect(readTask(store, created.task.id)?.["status"]).toBe("idle");
      },
      { timeout: 10_000 },
    );
    const hits = (await request(
      "/v1/search/tasks?query=hello&kind=history&archived=false",
    )) as TaskSearchPage;
    expect(hits.data[0]?.task).toMatchObject({ id: created.task.id, engine: "acp-fixture" });
    expect(
      ((await request(`${historyPath}/search-occurrences?query=hello`)) as SearchOccurrencesPage)
        .data[0]?.turnId,
    ).toBeTypeOf("string");
    expect((await readLines(launches)).every((engine) => engine === "acp-fixture")).toBe(true);
    expect((await fetch(`${address ?? ""}/v1/acp/agents/codex`)).ok).toBe(false);
    expect(await request(historyPath)).toMatchObject({ snapshot: { engine: "acp-fixture" } });
    await rm(offline);
    expect(await request("/v1/acp/agents/codex/defaults")).toMatchObject({
      configOptions: [
        { id: "model", currentValue: "gpt-5.6-sol" },
        { id: "mode", currentValue: "read-only" },
      ],
    });
    const codexTask = (await request(`/v1/projects/${project.id}/tasks`, { engine: "codex" })) as {
      task: { id: string };
    };
    store
      .prepare("UPDATE managed_tasks SET session_id=? WHERE id=?")
      .run("external-codex-history", codexTask.task.id);
    // 尚无本地投影的离线引擎必须明确报不可用，不能把旧 SDK 当作回退搜索源。
    await running.close();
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
        engine: "acp-fixture",
        writeAccess: "checking",
        turns: [expect.objectContaining({ status: "completed" })],
      },
    });
    // 首屏返回时后台进程可能尚未启动，按会话恢复的时限等待夹具写入启动记录。
    await vi.waitFor(
      async () => {
        expect(await readLines(launches)).toEqual(["acp-fixture"]);
      },
      { timeout: 10_000 },
    );
    expect(
      await request("/v1/search/tasks?query=hello&kind=history&archived=false&engines=acp-fixture"),
    ).toMatchObject({ data: [{ task: { engine: "acp-fixture" } }] });
    expect(await readLines(launches)).toEqual(["acp-fixture"]);
    expect(
      await request(
        "/v1/search/tasks?query=hello&kind=history&archived=false&engines=codex,acp-fixture",
      ),
    ).toMatchObject({ data: [{ task: { engine: "acp-fixture" } }], unavailableEngines: ["codex"] });
    expect(await readLines(loaded)).toEqual([]);
    await rm(restore);
    const binding = readTask(store, created.task.id);
    await vi.waitFor(
      async () => {
        expect(await readLines(loaded)).toEqual([binding?.["sessionId"]]);
      },
      { timeout: 10_000 },
    );
  } finally {
    await rm(restore, { force: true });
    await running.close();
    store.close();
  }
});
