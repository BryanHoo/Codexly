import { listSessions } from "../../codefree-o-acp/src/codefree-session.js";
import type { CodefreeServer } from "../../codefree-o-acp/src/codefree-server.js";
import { createAcpLocalTask } from "./task-creation.js";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { expect, it, vi } from "vitest";
import type { LocalCatalogStore, LocalTask, CatalogOperations } from "@codexly/core";
import type { AcpAgentRegistration } from "@codexly/protocol";
import { AcpConnection } from "./connection.js";
import { importAcpCatalog } from "./catalog-import.js";
import { AcpRuntime, type AcpAgentLauncher } from "./runtime.js";
import { mkdtemp, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgentService } from "./agent-service.js";
import { AcpSettingsStore } from "./settings-store.js";
import { withStorageCatalog } from "./storage-catalog.test-support.js";

async function fixture(retainSettingsSession = false, paths = ["/project"], cwd = "/other") {
  const tasks = new Map<string, LocalTask>();
  tasks.set("old-id", {
    id: "old-id",
    projectId: "project",
    provider: "codex",
    sessionId: "native",
    cwd: "/project",
    title: "用户重命名",
    pinned: true,
    archived: true,
    status: "idle",
    updatedAt: 50,
  });
  const store: LocalCatalogStore = {
    catalog: <K extends keyof CatalogOperations>(
      operation: K,
      payload: CatalogOperations[K][0],
    ) => {
      let result: unknown;
      if (operation === "task.bindings") result = [...tasks.values()];
      else if (operation === "project.list")
        result = paths.map((path, i) => ({
          id: i ? "other" : "project",
          path,
          name: "项目",
          createdAt: "2026-01-01",
        }));
      else if (operation === "task.put") {
        const task = payload as LocalTask;
        if (!tasks.has(task.id)) tasks.set(task.id, task);
        result = tasks.get(task.id);
      } else throw new Error(operation);
      return Promise.resolve(result as CatalogOperations[K][1]);
    },
  };
  const a = new TransformStream<acp.AnyMessage, acp.AnyMessage>(),
    b = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const list = vi.fn(
    ({ params }: acp.AgentRequestContext<acp.ListSessionsRequest>): acp.ListSessionsResponse =>
      params.cursor
        ? {
            sessions: [
              {
                sessionId: "new",
                cwd,
                title: "新任务",
                updatedAt: "2026-01-02T00:00:00Z",
              },
            ],
          }
        : {
            sessions: [
              { sessionId: "native", cwd: "/project", title: "agent 标题" },
              ...(retainSettingsSession
                ? ["settings-1", "settings-2"].map((sessionId) => ({
                    sessionId,
                    cwd: "/project",
                    title: "配置辅助会话",
                  }))
                : []),
            ],
            nextCursor: "page-2",
          },
  );
  let settingsSessions = 0;
  const peer = acp
    .agent({ name: "test" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: "test-agent", version: "1" },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, list: {} },
      },
    }))
    .onRequest(acp.methods.agent.session.list, list)
    .onRequest(acp.methods.agent.session.new, () => ({
      sessionId: `settings-${String(++settingsSessions)}`,
      configOptions: [],
    }))
    .onRequest(acp.methods.agent.session.close, () => ({}))
    .connect({ readable: a.readable, writable: b.writable });
  const connection = await AcpConnection.connect({ readable: b.readable, writable: a.writable });
  return {
    tasks,
    store: withStorageCatalog(store),
    list,
    connection,
    close() {
      connection.close();
      peer.close();
    },
  };
}
it("CodeFree O 按父会话关系跳过子代理并隐藏旧版误导入的任务", async () => {
  const f = await fixture();
  const engine = "acp-codefree-o";
  try {
    f.list.mockReturnValueOnce({ sessions: [{ sessionId: "old", cwd: "/project" }] });
    await importAcpCatalog(engine, f.connection, f.store);
    const info = {
      location: { directory: "/project" },
      title: "截图 (@explore subagent)",
      time: { updated: 1000 },
    };
    const server = {
      json: vi.fn().mockResolvedValue({
        data: [
          { ...info, id: "old", parentID: "root" },
          { ...info, id: "child", parentID: "old" },
          { ...info, id: "root" },
        ],
        cursor: {},
      }),
    } as unknown as CodefreeServer;
    f.list.mockReturnValueOnce(await listSessions(server, {}));
    await importAcpCatalog(engine, f.connection, f.store);
    const ids = [...f.tasks.values()].filter((t) => t.provider === engine).map((t) => t.sessionId);
    expect(ids).toEqual(["old", "root"]);
    expect(await f.store.catalog("acp.session.background.list", { engine })).toEqual(["old"]);
  } finally {
    f.close();
  }
});

it("分页发现历史保持既有身份和管理状态，重复导入不创建重复任务且两引擎分离", async () => {
  const f = await fixture();
  try {
    const old = structuredClone(f.tasks.get("old-id"));
    await importAcpCatalog("codex", f.connection, f.store);
    expect(f.tasks.get("old-id")).toEqual(old);
    expect(f.tasks.size).toBe(2);
    const added = [...f.tasks.values()].find((task) => task.sessionId === "new");
    expect(added).toMatchObject({ projectId: null, provider: "codex", cwd: "/other" });
    await importAcpCatalog("codex", f.connection, f.store);
    expect(f.tasks.size).toBe(2);
    await importAcpCatalog("claude", f.connection, f.store);
    expect(f.tasks.size).toBe(4);
    expect(
      [...f.tasks.values()].find(
        (task) => task.provider === "claude" && task.sessionId === "native",
      )?.projectId,
    ).toBe("project");
  } finally {
    f.close();
  }
});

it("历史重新导入跳过已登记的后台会话，并保留其他引擎的同名会话", async () => {
  const f = await fixture();
  try {
    await f.store.catalog("acp.session.background", { engine: "codex", sessionId: "new" });
    await importAcpCatalog("codex", f.connection, f.store);
    expect([...f.tasks.values()].map((task) => task.sessionId)).toEqual(["native"]);
    await importAcpCatalog("claude", f.connection, f.store);
    expect([...f.tasks.values()]).toContainEqual(
      expect.objectContaining({ provider: "claude", sessionId: "new" }),
    );
  } finally {
    f.close();
  }
});

it("首次成功读取 ACP 配置后自动发现目录，后续读取不重复扫描且不创建应用任务", async () => {
  const f = await fixture(true);
  const root = await mkdtemp(join(tmpdir(), "acp-ready-catalog-"));
  const service = new AcpAgentService(
    "claude",
    root,
    new AcpSettingsStore(root),
    () =>
      Promise.resolve({
        connection: f.connection,
        close: () => {
          f.close();
          return Promise.resolve();
        },
      }),
    f.store,
  );
  try {
    await service.previewConfig(root, { values: {} });
    await service.readDefaults();
    expect(f.tasks.size).toBe(3);
    expect(await f.store.catalog("acp.session.background.list", { engine: "claude" })).toEqual([
      "settings-1",
      "settings-2",
    ]);
    expect(f.list).toHaveBeenCalledTimes(2);
    await service.readDefaults();
    expect(f.list).toHaveBeenCalledTimes(2);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
it("分页循环、异常与取消不删除已有绑定，允许从头安全重试", async () => {
  const f = await fixture();
  try {
    f.list.mockReturnValue({ sessions: [], nextCursor: "cycle" });
    await expect(importAcpCatalog("codex", f.connection, f.store)).rejects.toThrow("分页");
    expect(f.tasks.size).toBe(1);
    f.list.mockImplementationOnce(() => {
      throw acp.RequestError.authRequired();
    });
    await expect(importAcpCatalog("codex", f.connection, f.store)).rejects.toMatchObject({
      code: -32000,
    });
    expect(f.tasks.size).toBe(1);
    f.list.mockClear();
    const controller = new AbortController();
    controller.abort();
    await expect(
      importAcpCatalog("codex", f.connection, f.store, controller.signal),
    ).rejects.toThrow();
    expect(f.list).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});
it("运行时目录发现只启动指定引擎，预先取消不启动任何 agent", async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), "acp-catalog-"));
  const launch = vi.fn<AcpAgentLauncher>(() =>
    Promise.resolve({
      connection: f.connection,
      close: () => {
        f.close();
        return Promise.resolve();
      },
    }),
  );
  const runtime = new AcpRuntime(root, f.store, launch);
  try {
    const registration: AcpAgentRegistration = {
      engine: "claude",
      name: "Claude",
      command: "claude-acp",
      args: [],
      enabled: false,
    };
    const agent = runtime.agents.claude;
    // 通过真实目录完成注册和启用，启动仍由注入的 ACP 连接接管。
    vi.spyOn(agent, "inspect").mockResolvedValue({
      engine: "claude",
      protocolVersion: 1,
      authMethods: [],
      authStatus: { kind: "account", label: "Claude" },
    });
    await runtime.catalog.configure(registration);
    await expect(runtime.importCatalog("claude")).rejects.toThrow("安装并启用");
    expect(launch).not.toHaveBeenCalled();
    await runtime.catalog.configure({ ...registration, enabled: true });

    const controller = new AbortController();
    controller.abort();
    await expect(runtime.importCatalog("claude", controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(launch).not.toHaveBeenCalled();
    await runtime.importCatalog("claude");
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0]?.[0]).toBe("claude");
    expect(f.tasks.size).toBe(3);
  } finally {
    await runtime.close();
    f.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("任务保存已授权的真实目录，拒绝其他目录", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "acp-path-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const alias = join(dir, "alias");
  await symlink(dir, alias, "junction");
  const scope = {
    id: "project",
    kind: "project" as const,
    rootPath: alias,
    runtimeWorkspaceRoots: [alias],
  };
  for (const options of [{}, { workspacePath: alias }])
    expect((await createAcpLocalTask("codex", scope, options)).cwd).toBe(await realpath(dir));
  await expect(createAcpLocalTask("codex", scope, { workspacePath: tmpdir() })).rejects.toThrow(
    "不属于",
  );
});

it("历史目录别名仅绑定唯一真实项目，多个候选保持普通聊天", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "acp-import-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const root = await realpath(dir),
    alias = join(dir, "alias"),
    other = join(dir, "other");
  await symlink(root, alias, "junction");
  await symlink(root, other, "junction");
  for (const paths of [[root], [root, other]]) {
    const f = await fixture(false, paths, alias);
    try {
      await importAcpCatalog("codex", f.connection, f.store);
      expect([...f.tasks.values()].find((t) => t.sessionId === "new")).toMatchObject(
        paths.length === 1 ? { projectId: "project", cwd: root } : { projectId: null, cwd: alias },
      );
    } finally {
      f.close();
    }
  }
});
