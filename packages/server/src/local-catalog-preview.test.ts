import Database from "better-sqlite3";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  applicationPreferencesFromLegacy,
  generateApplicationText,
  EngineProjectRouter,
  localTaskMetadata,
  type AgentExecutionAdapter,
} from "@codexly/core";
import { createWorkspace, openRepository } from "./sqlite-state-repository.test-support.js";

const task = {
  id: "preview-task",
  projectId: null,
  title: "",
  cwd: "/work",
  provider: "codex",
  sessionId: "native-preview",
  updatedAt: 100,
  pinned: false,
  archived: false,
  status: "idle",
};

it("hides verified empty CodeFree imports and shows them again after native activity", async () => {
  const root = await createWorkspace();
  const path = join(root, ".codefree-o", ".local", "share");
  await mkdir(path, { recursive: true });
  const source = new Database(join(path, "codefree.db"));
  const title = "New session - 2026-11-27T09:28:27.870Z";
  source.exec(
    "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE message (session_id TEXT)",
  );
  const insert = source.prepare("INSERT INTO session VALUES (?, ?)");
  for (const id of ["empty", "with-message", "managed", "pinned"]) insert.run(id, title);
  const addMessage = source.prepare("INSERT INTO message VALUES (?)");
  addMessage.run("with-message");
  vi.stubEnv("OPENCODE_TEST_HOME", root);
  try {
    const store = await openRepository(root);
    for (const sessionId of ["empty", "with-message", "managed", "pinned", "unknown"]) {
      await store.catalog("task.put", {
        ...task,
        id: sessionId === "managed" ? "user-managed" : `acp-import-acp-codefree-o-${sessionId}`,
        provider: "acp-codefree-o",
        sessionId,
        title,
        pinned: sessionId === "pinned",
      });
    }
    const list = async (repository: typeof store) =>
      (await repository.catalog("task.list", {})).data.map((entry) => entry.sessionId).sort();
    expect(await list(store)).toEqual(["managed", "pinned", "unknown", "with-message"]);
    expect(await store.catalog("task.read", { id: "acp-import-acp-codefree-o-empty" })).toBeNull();
    await store.close();
    addMessage.run("empty");
    const reopened = await openRepository(root);
    try {
      expect(await list(reopened)).toEqual([
        "empty",
        "managed",
        "pinned",
        "unknown",
        "with-message",
      ]);
    } finally {
      await reopened.close();
    }
  } finally {
    source.close();
    vi.unstubAllEnvs();
  }
});

it("keeps ACP background identities out of the chat catalog after reopening", async () => {
  const root = await createWorkspace();
  const store = await openRepository(root);
  const imported = { ...task, id: "acp-import-codex-background", title: "生成提交信息" };
  await store.catalog("task.put", imported);
  await store.catalog("acp.session.background", { engine: "codex", sessionId: task.sessionId });
  await store.catalog("task.put", { ...task, id: "claude-chat", provider: "claude" });
  await store.close();
  const reopened = await openRepository(root);
  try {
    expect(await reopened.catalog("task.list", {})).toMatchObject({
      data: [{ id: "claude-chat" }],
    });
    expect(await reopened.catalog("task.read", { id: imported.id })).toBeNull();
    expect(await reopened.catalog("acp.session.background.list", { engine: "codex" })).toContain(
      task.sessionId,
    );
  } finally {
    await reopened.close();
  }
});

it("hides old generated chats based on the native first prompt and preserves similar user chats", async () => {
  const root = await createWorkspace();
  const native = new Database(join(root, "state_5.sqlite"));
  native.exec(
    "CREATE TABLE threads (id TEXT PRIMARY KEY, preview TEXT, first_user_message TEXT, source TEXT, originator TEXT)",
  );
  const writeNative = native.prepare("INSERT INTO threads VALUES (?, ?, ?, 'vscode', ?)");
  const preferences = {
    ...applicationPreferencesFromLegacy({ taskTitlePrompt: "自定义标题规则" }),
    promptOptimizationEnabled: true,
  };
  for (const purpose of ["commit", "title", "optimize"] as const) {
    await generateApplicationText(
      preferences,
      root,
      { purpose, text: "用户输入" },
      new AbortController().signal,
      (_engine, _cwd, prompt) => {
        writeNative.run(purpose, "生成提交信息", prompt, "codexly");
        if (purpose === "title") writeNative.run("external", "生成提交信息", prompt, "other");
        return Promise.resolve(purpose === "title" ? '{"title":"标题"}' : '{"message":"生成结果"}');
      },
    );
  }
  writeNative.run("user", "生成提交信息", "请为修复生成提交信息", "codexly");
  native.close();
  const store = await openRepository(root);
  for (const sessionId of ["commit", "title", "optimize", "external", "user"]) {
    await store.catalog("task.put", {
      ...task,
      id: `acp-import-codex-${sessionId}`,
      sessionId,
      title: "生成提交信息",
    });
  }
  await store.close();
  vi.stubEnv("CODEX_SQLITE_HOME", root);
  const reopened = await openRepository(root);
  try {
    const result = await reopened.catalog("task.list", { searchTerm: "提交信息" });
    expect(result.data.map((entry) => entry.sessionId).sort()).toEqual(["external", "user"]);
  } finally {
    await reopened.close();
    vi.unstubAllEnvs();
  }
});

it("persists the user preview before execution so an interrupted title generator cannot lose it", async () => {
  const root = await createWorkspace();
  const store = await openRepository(root);
  await store.catalog("task.put", task);
  const startTurn = vi.fn(async () => {
    expect(await store.catalog("task.read", { id: task.id })).toMatchObject({
      preview: "首条用户请求",
    });
    throw new Error("Execution or title generation interrupted");
  });
  const adapter = { startTurn } as unknown as AgentExecutionAdapter;
  const router = new EngineProjectRouter(
    { kind: "temporary", id: "temporary", rootPath: root, runtimeWorkspaceRoots: [] },
    store,
    { codex: adapter, claude: adapter },
  );
  await expect(
    router.startTurn(
      task.id,
      {
        text: "首条用户请求\n后续行",
        files: [],
        images: [],
        skills: [],
        textAttachments: [],
      },
      {} as never,
    ),
  ).rejects.toThrow("interrupted");
  await store.close();
  const reopened = await openRepository(root);
  const saved = await reopened.catalog("task.read", { id: task.id });
  expect(saved && localTaskMetadata(saved).title).toBe("首条用户请求");
});

it("keeps the first preview after reopening without treating it as a generated name", async () => {
  const root = await createWorkspace();
  const store = await openRepository(root);
  await store.catalog("task.put", task);
  await store.catalog("task.preview", { id: task.id, preview: "  修复重启标题\n第二行  " });
  await store.catalog("task.preview", { id: task.id, preview: "后续消息不能改写" });
  await store.close();
  const reopened = await openRepository(root);
  const page = await reopened.catalog("task.list", { projectId: null, searchTerm: "重启" });
  expect(page.data).toHaveLength(1);
  expect(page.data[0]).toMatchObject({ title: "", preview: "修复重启标题", updatedAt: 100 });
  const loaded = page.data[0];
  expect(loaded && localTaskMetadata(loaded).title).toBe("修复重启标题");
  await reopened.catalog("task.patch", { id: task.id, title: "正式标题" });
  const renamed = await reopened.catalog("task.read", { id: task.id });
  expect(renamed && localTaskMetadata(renamed).title).toBe("正式标题");
});

it("recovers only missing previews by native session identity without changing management state", async () => {
  const root = await createWorkspace();
  const store = await openRepository(root);
  await store.catalog("task.put", { ...task, archived: true, pinned: true });
  await store.catalog("task.put", {
    ...task,
    id: "named",
    sessionId: "native-named",
    title: "手动标题",
  });
  const sourcePath = join(root, "native.sqlite");
  const source = new Database(sourcePath);
  source.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, preview TEXT NOT NULL)");
  source.prepare("INSERT INTO threads VALUES (?,?)").run(task.sessionId, "恢复旧预览\n保留正文");
  source.prepare("INSERT INTO threads VALUES (?,?)").run("native-named", "不覆盖手动名称");
  source.close();
  expect(await store.catalog("task.recoverPreviews", { databasePath: sourcePath })).toBe(1);
  expect(await store.catalog("task.recoverPreviews", { databasePath: sourcePath })).toBe(0);
  expect(await store.catalog("task.read", { id: task.id })).toMatchObject({
    title: "",
    preview: "恢复旧预览",
    archived: true,
    pinned: true,
    updatedAt: 100,
  });
  expect(await store.catalog("task.read", { id: "named" })).toMatchObject({ title: "手动标题" });
  expect(await store.catalog("task.read", { id: "native-preview" })).toBeNull();
});

it("upgrades an old catalog and restores previews during startup before listing tasks", async () => {
  const root = await createWorkspace();
  const store = await openRepository(root);
  await store.catalog("task.put", task);
  await store.close();
  const old = new Database(join(root, "state.sqlite3"));
  old.exec("DROP TABLE managed_task_previews");
  old.close();
  const source = new Database(join(root, "state_5.sqlite"));
  source.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, preview TEXT NOT NULL)");
  source.prepare("INSERT INTO threads VALUES (?,?)").run(task.sessionId, "启动时自动恢复");
  source.close();
  vi.stubEnv("CODEX_SQLITE_HOME", root);
  try {
    const reopened = await openRepository(root);
    const page = await reopened.catalog("task.list", { projectId: null });
    const loaded = page.data[0];
    expect(loaded && localTaskMetadata(loaded).title).toBe("启动时自动恢复");
    await reopened.catalog("task.remove", { id: task.id });
    expect(
      await reopened.catalog("task.recoverPreviews", {
        databasePath: join(root, "state_5.sqlite"),
      }),
    ).toBe(0);
    expect(await reopened.catalog("task.read", { id: task.id })).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});
