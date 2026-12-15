import { expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentTaskPage, AgentTaskSnapshotResponse } from "@codexly/protocol";
import type { AgentProviderEvent } from "@codexly/core";
import { AcpHistory } from "../packages/provider-acp/src/history.js";
import { createCliAcpRuntime } from "./cli-acp-runtime.js";
import { AcpApplicationRuntime, AcpStorageLeases } from "@codexly/provider-acp";
import { createPersistentAgentPeer } from "../packages/provider-acp/test/persistent-agent.test-support.js";
import {
  createCodexlyServer,
  SqliteStateRepository,
  LocalProjectRepository,
} from "@codexly/server";
import {
  createProvider,
  createServerOptions,
} from "../packages/server/src/app-all.test-support.js";

// SQLite Worker 与实际磁盘提交在并发测试中可能超过 vi.waitFor 默认的一秒。
const historySettlement = { timeout: 5_000, interval: 50 };

it("轮询 16 个项目和临时工作区的任务目录不会创建 ACP 项目运行时", async () => {
  const directory = await mkdtemp(join(tmpdir(), "acp-project-capacity-"));
  const store = await SqliteStateRepository.open(join(directory, "state.sqlite3"));
  const { launch } = createPersistentAgentPeer();
  const runtime = new AcpApplicationRuntime(
    directory,
    store,
    () => Promise.resolve(undefined),
    launch,
  );
  const projectRepository = new LocalProjectRepository(store, store);
  const forProject = vi.spyOn(runtime, "forProject");
  const forTemporary = vi.spyOn(runtime, "forTemporary");
  let app: Awaited<ReturnType<typeof createCodexlyServer>> | undefined;
  try {
    app = await createCodexlyServer({
      ...createServerOptions(createProvider().provider),
      provider: runtime,
      projectRepository,
      localCatalogStore: store,
      settingsRepository: store,
    });
    const projectIds: string[] = [];
    for (let index = 0; index < 16; index += 1) {
      const path = join(directory, `project-${String(index)}`);
      await mkdir(path);
      const project = await projectRepository.register({
        idempotencyKey: `project-${String(index)}`,
        name: `project-${String(index)}`,
        roots: [{ path }],
      });
      projectIds.push(project.id);
    }
    for (const scope of ["temporary", ...projectIds.map((id) => `projects/${id}`)]) {
      const response = await app.inject(`/v1/${scope}/tasks?limit=25`);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ data: [], nextCursor: null });
    }
    expect(forProject).not.toHaveBeenCalled();
    expect(forTemporary).not.toHaveBeenCalled();

    // 装满执行运行时后，目录依然可读，新执行请求得到可重试的容量状态。
    for (let index = 0; index < 128; index += 1) {
      runtime.forScope({
        id: `runtime-${String(index)}`,
        kind: "project",
        rootPath: directory,
        runtimeWorkspaceRoots: [directory],
      });
    }
    const taskPath = `/v1/projects/${String(projectIds[0])}/tasks`;
    const server = app;
    const createTask = () =>
      server.inject({
        method: "POST",
        url: taskPath,
        headers: { "idempotency-key": "after-capacity" },
        payload: { engine: "claude" },
      });
    const capacity = await createTask();
    expect(capacity.statusCode, capacity.body).toBe(503);
    expect(capacity.json()).toMatchObject({ code: "ACP_PROJECT_CAPACITY", retryable: true });
    expect((await app.inject(taskPath)).statusCode).toBe(200);
    expect((await app.inject(taskPath + "/catalog")).statusCode).toBe(200);
    const activity = await app.inject("/v1/tasks/activity");
    expect(activity.statusCode).toBe(200);
    expect(activity.json()).toEqual({ data: [] });
    expect((await app.inject("/v1/projects/missing/tasks")).statusCode).toBe(404);
    await runtime.releaseProject("runtime-0");
    const created = await createTask();
    expect(created.statusCode, created.body).toBe(201);
    expect((await createTask()).json()).toEqual(created.json());
    expect((await app.inject(taskPath)).json<AgentTaskPage>().data).toHaveLength(1);
  } finally {
    await app?.close();
    await runtime.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("启动历史同步无需打开 ACP 设置即可导入并读取 CodeFree O 原生会话", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codefree-startup-history-"));
  const store = await SqliteStateRepository.open(join(directory, "state.sqlite3"));
  const engine = "acp-codefree-o";
  const agentDirectory = join(directory, "engines", "acp", "agents");
  const peer = createPersistentAgentPeer(undefined, undefined, false, () => ({
    sessions: [{ sessionId: "native", cwd: directory, title: "CodeFree 原生任务" }],
  }));
  peer.transcripts.set("native", [{ user: true, text: "启动前已有的会话正文" }]);
  const runtime = new AcpApplicationRuntime(
    join(directory, "engines", "acp"),
    store,
    () => Promise.resolve(undefined),
    peer.launch,
  );
  let app: Awaited<ReturnType<typeof createCodexlyServer>> | undefined;
  try {
    await mkdir(agentDirectory, { recursive: true });
    await writeFile(
      join(agentDirectory, engine + ".json"),
      JSON.stringify({ engine, name: "CodeFree O", command: "fixture", args: [], enabled: true }),
    );
    app = await createCodexlyServer({
      ...createServerOptions(createProvider().provider),
      provider: runtime,
      projectRepository: new LocalProjectRepository(store, store),
      localCatalogStore: store,
      settingsRepository: store,
    });
    const imported = await app.inject({
      method: "POST",
      url: `/v1/acp/agents/${engine}/history/import`,
      payload: {},
    });
    expect(imported.statusCode, imported.body).toBe(200);
    expect(peer.loaded).toEqual([]);
    const task = (await store.catalog("task.bindings", undefined)).find(
      (row) => row.provider === engine && row.sessionId === "native",
    );
    if (!task) throw new Error("缺少导入的 CodeFree O 任务");
    const snapshot = await app.inject({ method: "GET", url: "/v1/temporary/tasks/" + task.id });
    expect(snapshot.statusCode, snapshot.body).toBe(200);
    expect(snapshot.body).toContain("启动前已有的会话正文");
  } finally {
    await app?.close();
    await runtime.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const codexHistoryStates = ["无缓存", "空缓存待补齐", "已有缓存", "缓存待补齐", "直接发送"];

it.each(codexHistoryStates)("Codex 恢复原供应商 ID 后续发（%s）", async (history) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-native-route-"));
  const store = await SqliteStateRepository.open(join(directory, "state.sqlite3"));
  const { launch, transcripts, prompts } = createPersistentAgentPeer(
    undefined,
    (id, previous) =>
      id === "legacy" && previous !== (history === "已有缓存" ? "custom" : "my-relay")
        ? history === "已有缓存"
          ? {
              code: -32600,
              message: "Invalid request",
              data: {
                reason: "model_provider_mismatch",
                sessionId: id,
                modelProvider: "custom",
                currentModelProvider: "OpenAI",
              },
            }
          : {
              code: -32603,
              message: "Internal error",
              data: {
                details:
                  "failed to load configuration: Cannot change this thread's model provider from `my-relay` to `custom-gateway` on resume.\n\nCheck Codex config.",
              },
            }
        : undefined,
    true,
  );
  const runtime = new AcpApplicationRuntime(
    join(directory, "engines", "acp"),
    store,
    () => Promise.resolve(undefined),
    launch,
  );
  let app: Awaited<ReturnType<typeof createCodexlyServer>> | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    await runtime.settings.update("codex", (current) => ({
      ...current,
      providers: {
        openai: { providerId: "openai", apiType: "openai", baseUrl: "https://example.invalid" },
      },
    }));
    await store.catalog("project.put", {
      id: "project",
      path: directory,
      name: "升级前项目",
      createdAt: new Date().toISOString(),
    });
    transcripts.set("legacy", [
      { user: true, text: "旧问题" },
      { user: false, text: "旧正文" },
    ]);
    await store.catalog("task.put", {
      id: "old-task",
      provider: "codex",
      projectId: "project",
      sessionId: "legacy",
      cwd: directory,
      title: "旧任务",
      pinned: false,
      archived: false,
      status: "idle",
      updatedAt: 0,
    });
    const writes: AgentProviderEvent[] = [];
    const hasCachedTurns = history === "已有缓存" || history === "缓存待补齐";
    const cache = new AcpHistory(join(directory, "engines", "acp", "history"));
    if (history === "空缓存待补齐") await cache.markIncomplete("old-task");
    if (hasCachedTurns) {
      await cache.append(
        "old-task",
        {
          id: "cached",
          status: "completed",
          startedAt: null,
          completedAt: null,
          error: null,
          items: [{ id: "answer", type: "message", role: "assistant", text: "旧正文" }],
        },
        undefined,
        undefined,
        history === "缓存待补齐",
      );
      unsubscribe = runtime
        .forScope({
          id: "project",
          kind: "project",
          rootPath: directory,
          runtimeWorkspaceRoots: [directory],
        })
        .subscribeEvents((event) => {
          if (event.taskId === "old-task" && event.type === "acp.write_access.updated")
            writes.push(event);
        });
    }
    const server = (app = await createCodexlyServer({
      ...createServerOptions(createProvider().provider),
      provider: runtime,
      projectRepository: new LocalProjectRepository(store, store),
      localCatalogStore: store,
      settingsRepository: store,
      submissionRepository: store,
      queueRepository: store,
      asyncQuestionRepository: store,
    }));
    const oldPath = "/v1/projects/project/tasks/old-task";
    if (history !== "直接发送") {
      const openTask = async () => {
        const reads = await Promise.all(
          ["", "/queue", "/async-questions"].map((suffix) =>
            server.inject({ method: "GET", url: oldPath + suffix }),
          ),
        );
        expect(reads.map(({ statusCode }) => statusCode)).toEqual([200, 200, 200]);
        expect(reads[0]?.body).toContain("旧正文");
        return reads[0]?.json<AgentTaskSnapshotResponse>().snapshot.writeAccess;
      };
      if (history === "缓存待补齐") {
        // 桌面宿主独占缓存期间，Web 的三个并发请求只能读取已提交的正文，不能触发回放。
        const desktop = await SqliteStateRepository.open(join(directory, "state.sqlite3"));
        try {
          const other = new AcpHistory(cache.directory, new AcpStorageLeases(desktop));
          const release = await other.cache.acquire("old-task");
          try {
            expect(await openTask()).toBe("external");
            expect(writes).toEqual([]);
            await expect(cache.needsReplay("old-task")).resolves.toBe(true);
          } finally {
            await release();
          }
        } finally {
          await desktop.close();
        }
      }
      const access = await openTask();
      if (hasCachedTurns) {
        expect(access).toBe("checking");
        await expect
          .poll(() => writes[0]?.payload, historySettlement)
          .toEqual({
            access: "writable",
            ...(history === "缓存待补齐" && { historyChanged: true }),
          });
      } else {
        expect(access).toBe("writable");
      }
    }
    for (const [taskId, text] of [
      ["old-task", "续发旧任务"],
      [undefined, "提交新任务"],
    ] as const) {
      const submission = await app.inject({
        method: "POST",
        url: "/v1/projects/project/submissions",
        headers: { "idempotency-key": text === "续发旧任务" ? "legacy-continue" : "new-gateway" },
        payload: {
          type: "acp-prompt",
          engine: "codex",
          ...(taskId ? { taskId } : { initialConfig: {} }),
          input: { type: "prompt", text, attachments: [], skills: [] },
        },
      });
      expect(submission.statusCode, submission.body).toBe(201);
      await vi.waitFor(() => {
        expect(prompts).toContain(text);
      }, historySettlement);
    }
    expect(transcripts.get("legacy")?.map(({ text }) => text)).toContain("续发旧任务");
    expect((await store.catalog("task.read", { id: "old-task" }))?.sessionId).toBe("legacy");
  } finally {
    unsubscribe?.();
    await app?.close();
    await runtime.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(["codex", "claude"] as const)(
  "%s 的实际 HTTP/SQLite/ACP 装配在重启后沿原会话续聊",
  async (engine) => {
    const directory = await mkdtemp(join(tmpdir(), "cli-acp-integration-"));
    const projectRoot = join(directory, "project");
    const workspace = join(directory, "worktree");
    await mkdir(projectRoot);
    const git = promisify(execFile);
    await git("git", ["init", projectRoot]);
    await git("git", [
      "-C",
      projectRoot,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);
    await git("git", ["-C", projectRoot, "worktree", "add", "-b", "test", workspace]);
    const { launch, loaded, prompts, transcripts } = createPersistentAgentPeer();
    const completedTurns = new Set<string>();
    async function open() {
      const store = await SqliteStateRepository.open(join(directory, "state.sqlite3"));
      const projectRepository = new LocalProjectRepository(store, store);
      const runtime = new AcpApplicationRuntime(
        join(directory, "engines", "acp"),
        store,
        () => Promise.resolve({ defaultAgent: engine, defaultModel: "model-a" }),
        launch,
      );
      // HTTP、任务运行时及提交仓储均使用真实实现；只替换外部 agent 与无关宿主功能。
      const app = await createCodexlyServer({
        ...createServerOptions(createProvider().provider),
        provider: runtime,
        projectRepository,
        localCatalogStore: store,
        settingsRepository: store,
        submissionRepository: store,
        queueRepository: store,
      });
      let unsubscribe: (() => void) | undefined;
      return {
        app,
        store,
        async observeTurnCompletions() {
          const project = await projectRepository.read("project");
          if (!project) throw new Error("缺少续聊测试项目");
          unsubscribe = runtime.forProject(project).subscribeEvents((event) => {
            if (event.type === "turn.completed") completedTurns.add(event.payload.turn.id);
          });
        },
        async readSettledSnapshot(taskId: string, turnId: string) {
          // 完成事件在历史和 SQLite 元数据落盘后发布。等待期间只读内存，
          // 等目标回合进入终态再用 HTTP 快照验证持久化结果。
          await vi.waitFor(
            () => {
              expect(completedTurns).toContain(turnId);
            },
            { timeout: 20_000 },
          );
          const response = await app.inject({
            method: "GET",
            url: `/v1/projects/project/tasks/${taskId}`,
          });
          expect(response.statusCode, response.body).toBe(200);
          return response.json<AgentTaskSnapshotResponse>().snapshot;
        },
        close: async () => {
          unsubscribe?.();
          await app.close();
          await runtime.close();
          await store.close();
        },
      };
    }
    let current: Awaited<ReturnType<typeof open>> | undefined;
    try {
      current = await open();
      await current.store.catalog("project.put", {
        id: "project",
        path: projectRoot,
        name: "项目",
        createdAt: new Date().toISOString(),
      });
      await current.observeTurnCompletions();
      // 旧应用任务尚无 ACP 缓存，必须按原生 ID 加载历史，不能另建模型会话替代。
      transcripts.set("external-old", [
        { user: true, text: "旧问题" },
        { user: false, text: "旧回答" },
      ]);
      await current.store.catalog("task.put", {
        id: "legacy-task",
        provider: engine,
        projectId: "project",
        sessionId: "external-old",
        cwd: workspace,
        title: "旧标题",
        pinned: true,
        archived: false,
        status: "idle",
        updatedAt: 0,
      });
      const old = await current.app.inject({
        method: "GET",
        url: "/v1/projects/project/tasks/legacy-task",
      });
      expect(old.statusCode, old.body).toBe(200);
      expect(old.body).toContain("旧回答");
      const first = await current.app.inject({
        method: "POST",
        url: "/v1/projects/project/submissions",
        headers: { "idempotency-key": "first" },
        payload: {
          type: "acp-prompt",
          engine,
          workspacePath: workspace,
          input: { type: "prompt", text: "第一条", attachments: [], skills: [] },
        },
      });
      expect(first.statusCode, first.body).toBe(201);
      const firstBody = first.json<{ taskId: string; turn: { id: string } }>();
      const taskId = firstBody.taskId;
      const firstSnapshot = await current.readSettledSnapshot(taskId, firstBody.turn.id);
      expect(firstSnapshot.turns[0]?.status).toBe("completed");
      const binding = await current.store.catalog("task.read", { id: taskId });
      expect(binding?.provider).toBe(engine);
      expect(binding?.sessionId).toBeTruthy();
      await current.close();
      current = undefined;
      current = await open();
      await current.observeTurnCompletions();
      const repeated = await current.app.inject({
        method: "POST",
        url: "/v1/projects/project/submissions",
        headers: { "idempotency-key": "first" },
        payload: {
          type: "acp-prompt",
          engine,
          workspacePath: workspace,
          input: { type: "prompt", text: "第一条", attachments: [], skills: [] },
        },
      });
      expect(repeated.statusCode, repeated.body).toBe(201);
      const repeatedBody = repeated.json<{ taskId: string; turn: { id: string } }>();
      expect(repeatedBody.taskId).toBe(taskId);
      expect(repeatedBody.turn.id).toBe(firstBody.turn.id);
      const second = await current.app.inject({
        method: "POST",
        url: "/v1/projects/project/submissions",
        headers: { "idempotency-key": "second" },
        payload: {
          type: "acp-prompt",
          taskId,
          input: { type: "prompt", text: "第二条", attachments: [], skills: [] },
        },
      });
      expect(second.statusCode, second.body).toBe(201);
      const secondTurnId = second.json<{ turn: { id: string } }>().turn.id;
      const snapshot = await current.readSettledSnapshot(taskId, secondTurnId);
      expect(snapshot.turns).toHaveLength(2);
      // 重启重放不能改变既有应用回合身份，否则搜索锚点和时间线引用会失效。
      expect(snapshot.turns[0]?.id).toBe(firstBody.turn.id);
      expect(snapshot.turns[1]?.id).toBe(secondTurnId);
      expect(snapshot.turns.map(({ status, error }) => ({ status, error }))).toEqual([
        { status: "completed", error: null },
        { status: "completed", error: null },
      ]);
      expect((await current.store.catalog("task.read", { id: taskId }))?.sessionId).toBe(
        binding?.sessionId,
      );
      expect(loaded).toContain(binding?.sessionId);
      expect(prompts.filter((text) => text === "第一条")).toHaveLength(1);
      expect(prompts.filter((text) => text === "第二条")).toHaveLength(1);
      const continued = await current.app.inject({
        method: "POST",
        url: "/v1/projects/project/submissions",
        headers: { "idempotency-key": "legacy-continue" },
        payload: {
          type: "acp-prompt",
          taskId: "legacy-task",
          input: { type: "prompt", text: "旧任务续聊", attachments: [], skills: [] },
        },
      });
      expect(continued.statusCode, continued.body).toBe(201);
      const continuedTurnId = continued.json<{ turn: { id: string } }>().turn.id;
      const legacySnapshot = await current.readSettledSnapshot("legacy-task", continuedTurnId);
      expect(legacySnapshot.turns).toHaveLength(2);
      expect(legacySnapshot.turns[1]).toMatchObject({ id: continuedTurnId, status: "completed" });
      expect(JSON.stringify(legacySnapshot.turns[0]?.items)).toContain("旧回答");
      expect(await current.store.catalog("task.read", { id: "legacy-task" })).toMatchObject({
        sessionId: "external-old",
        title: "旧标题",
        pinned: true,
      });
    } finally {
      await current?.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

const instructionSources = ["override", "codex", "claude", "managed"] as const;

it.each(instructionSources)("Web 启动只迁移优先来源 %s", async (source) => {
  const directory = await mkdtemp(join(tmpdir(), "cli-acp-instructions-"));
  const codex = join(directory, "codex-home");
  const claude = join(directory, "claude-home");
  await Promise.all([mkdir(codex), mkdir(claude)]);
  const managed = "Codexly 指令\r\n";
  const codexBody =
    source === "managed"
      ? "# 用户指令\r\n\r\n<!-- codexly:global-instructions:start -->\r\n" +
        managed +
        "\r\n<!-- codexly:global-instructions:end -->\r\n用户追加的指令"
      : "# Codex 旧指令\r\n  " + "保留".repeat(5000);
  const override = "Codex 临时覆盖\n";
  const claudeBody = "Claude 旧指令\n";
  const codexFile = join(codex, "AGENTS.md");
  const claudeFile = join(claude, "CLAUDE.md");
  await Promise.all([
    writeFile(codexFile, source === "claude" ? "  \n" : codexBody),
    writeFile(join(codex, "AGENTS.override.md"), source === "override" ? override : ""),
    writeFile(claudeFile, claudeBody),
  ]);
  const store = await SqliteStateRepository.open(join(directory, "state.sqlite3"));
  const baseline = {
    defaultAgent: "codex",
    defaultModel: null,
    commitMessagePrompt: "",
    taskTitlePrompt: "保留现有偏好",
    promptOptimizationPrompt: "",
    defaultOpenAppId: null,
    followUpBehavior: "queue",
    pet: { enabled: false, selectedPetId: null },
  } as const;
  const start = () =>
    createCliAcpRuntime({
      applicationDirectory: directory,
      store,
      environment: { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude },
    });
  try {
    await store.catalog("app.preferences.patch", {
      baseline,
      changes: { followUpBehavior: "steer" },
    });
    await (await start()).close();
    const migrated = await store.catalog("app.preferences.read", {});
    expect(migrated?.taskTitlePrompt).toBe("保留现有偏好");
    expect(migrated?.followUpBehavior).toBe("steer");
    const expected = { override, codex: codexBody, claude: claudeBody, managed }[source];
    expect(migrated?.globalInstructions).toBe(expected);
    expect(await readFile(codexFile, "utf8")).toBe(source === "claude" ? "  \n" : codexBody);
    expect(await readFile(claudeFile, "utf8")).toBe(claudeBody);

    await writeFile(join(codex, "AGENTS.override.md"), "后续改动");
    await (await start()).close();
    expect((await store.catalog("app.preferences.read", {}))?.globalInstructions).toBe(expected);

    await store.catalog("app.preferences.patch", {
      baseline,
      changes: { globalInstructions: "" },
    });
    await (await start()).close();
    expect((await store.catalog("app.preferences.read", {}))?.globalInstructions).toBe("");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
