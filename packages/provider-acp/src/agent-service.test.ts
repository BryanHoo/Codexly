import { projectAcpConfig } from "./session-options.js";
import { withStorageCatalog } from "./storage-catalog.test-support.js";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpConnection } from "./connection.js";
import { AcpAgentService } from "./agent-service.js";
import { AcpSettingsStore } from "./settings-store.js";
import type { AcpAgentLauncher } from "./runtime.js";
import { AcpRuntime } from "./runtime.js";
import {
  AgentModelUnavailableError,
  type AgentTaskScope,
  type EngineProjectRouter,
} from "@codexly/core";

const initial: acp.SessionConfigOption[] = [
  {
    id: "model",
    name: "模型",
    category: "model",
    type: "select",
    currentValue: "a",
    options: [
      { value: "a", name: "A" },
      { value: "b", name: "B" },
    ],
  },
  {
    id: "effort",
    name: "思考",
    category: "thought_level",
    type: "select",
    currentValue: "low",
    options: [{ value: "low", name: "低" }],
  },
];
async function fixture(
  nativeStatus?: () => Record<string, unknown>,
  quotaExtension: boolean | "standard" = false,
  logout?: () => void,
) {
  const root = await mkdtemp(join(tmpdir(), "acp-settings-"));
  const authenticate = vi.fn<
    (
      context: acp.AgentRequestContext<acp.AuthenticateRequest>,
    ) => acp.AuthenticateResponse | Promise<acp.AuthenticateResponse>
  >(({ params }) => {
    if (params.methodId === "fail") throw acp.RequestError.authRequired();
    return {};
  });
  const closed = vi.fn(() => ({}));
  const open = vi.fn<(sessionId: string) => acp.NewSessionResponse>((sessionId) => ({
    sessionId,
    configOptions: structuredClone(initial),
  }));
  const applied = vi.fn();
  const transformOptions = vi.fn((_id: string, options: acp.SessionConfigOption[]) => options);
  const routingSet = vi.fn<
    (ctx: acp.AgentRequestContext<acp.SetProviderRequest>) => Record<string, never>
  >(() => ({}));
  let sequence = 0;
  const launch = vi.fn<AcpAgentLauncher>(async (_engine, _scope, callbacks) => {
    const a = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const b = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const sessions = new Map<string, acp.SessionConfigOption[]>();
    const peer = acp
      .agent({ name: "test" })
      .onRequest(acp.methods.agent.initialize, ({ client }) => {
        const authStatus = nativeStatus?.();
        if (authStatus)
          setTimeout(() => {
            void client.notify("_auth/status_update", { authStatus });
          }, 10);
        return {
          protocolVersion: 1,
          agentInfo: { name: "test-agent", version: "1" },
          authMethods: [
            { id: "login", name: "登录" },
            { id: "api-key", name: "API Key" },
            { id: "fail", name: "失败" },
            { id: "terminal", name: "终端", type: "terminal" as const, command: "login" },
          ],
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, close: {}, list: {} },
            providers: {},
            ...(logout ? { auth: { logout: {} } } : {}),
            ...(quotaExtension === "standard"
              ? { quota: {} }
              : quotaExtension
                ? { _meta: { "codexly/account-quota": 1 } }
                : {}),
            ...(nativeStatus ? { _meta: { authStatus: {} } } : {}),
          },
        };
      })
      .onRequest(
        "_codexly/account/quota",
        (value) => value,
        () => ({ fiveHour: 5, sevenDay: 80, reason: null }),
      )
      .onRequest(acp.methods.agent.quota.status, async ({ client }) => {
        await client.notify(acp.methods.client.quota.statusUpdate, {
          pools: [
            {
              poolId: "main",
              meters: [
                { meterId: "one", window: "PT5H", usedPercent: 120 },
                { meterId: "two", window: "P7D", remaining: 3, limit: 4 },
                { meterId: "three", label: "月度", window: "P1M", used: 1, limit: 10 },
              ],
            },
          ],
        });
        return { pools: [] };
      })
      .onRequest(acp.methods.agent.authenticate, authenticate)
      .onRequest(acp.methods.agent.logout, () => logout?.())
      .onRequest(acp.methods.agent.providers.list, () => ({
        providers: [{ providerId: "main", supported: ["openai"], required: false, current: null }],
      }))
      .onRequest(acp.methods.agent.providers.set, routingSet)
      .onRequest(acp.methods.agent.session.new, () => {
        const sessionId = `settings-${String(++sequence)}`;
        sessions.set(sessionId, structuredClone(initial));
        return open(sessionId);
      })
      .onRequest(acp.methods.agent.session.list, () => ({ sessions: [] }))
      .onRequest(acp.methods.agent.session.close, closed)
      .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
        applied(params.configId, params.value);
        const options = sessions.get(params.sessionId);
        const option = options?.find((value) => value.id === params.configId);
        if (!options || !option) throw new Error("缺少测试会话配置");
        if (option.type === "select" && typeof params.value === "string")
          option.currentValue = params.value;
        if (option.type === "boolean" && typeof params.value === "boolean")
          option.currentValue = params.value;
        if (params.configId === "model") {
          const effort = options[1];
          if (effort?.type === "select")
            effort.options = [
              { value: "low", name: "低" },
              { value: "high", name: "高" },
            ];
        }
        const configOptions = transformOptions(params.configId, options);
        sessions.set(params.sessionId, configOptions);
        return { configOptions };
      })
      .connect({ readable: a.readable, writable: b.writable });
    const connection = await AcpConnection.connect(
      { readable: b.readable, writable: a.writable },
      callbacks,
    );
    return {
      connection,
      close: () => {
        connection.close();
        peer.close();
        return Promise.resolve();
      },
    };
  });
  const store = new AcpSettingsStore(root, undefined, undefined, {
    CLAUDE_CONFIG_DIR: join(root, "native"),
  });
  const service = new AcpAgentService("claude", root, store, launch, undefined, () =>
    Promise.resolve(undefined),
  );
  return {
    root,
    service,
    store,
    authenticate,
    applied,
    transformOptions,
    routingSet,
    closed,
    open,
    launch,
    async dispose() {
      await service.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it("退出清理应用供应商和 Agent 凭据，重读也不会恢复旧连接", async () => {
  let kind = "account";
  const logout = vi.fn(() => {
    kind = "none";
  });
  const f = await fixture(() => ({ kind, label: "Test" }), false, logout);
  try {
    await f.service.providers.configure({
      providerId: "main",
      apiType: "openai",
      baseUrl: "https://custom.example/v1",
      headers: { Authorization: "Bearer fixture-key" },
    });
    expect((await f.service.inspect()).connection?.source).toBe("application");
    await f.service.logout();
    expect(await f.store.inspect("claude")).toMatchObject({ providers: {} });
    const profile = await f.service.inspect();
    expect(profile.connection).toBeUndefined();
    expect(profile.authStatus?.kind).toBe("none");
    expect(logout).toHaveBeenCalledOnce();
  } finally {
    await f.dispose();
  }
});

it("CodeFree O 复用已验证连接与草稿预览，凭据更新后重新读取", async () => {
  const f = await fixture();
  let revision = "first";
  const service = new AcpAgentService(
    "acp-codefree-o",
    f.root,
    f.store,
    f.launch,
    undefined,
    undefined,
    () => Promise.resolve(revision),
  );
  try {
    expect((await service.inspect()).authStatus?.kind).toBe("account");
    await service.inspect();
    expect(f.launch).toHaveBeenCalledTimes(1);
    await service.previewConfig(f.root, { values: {} });
    await service.previewConfig(f.root, { values: {} });
    expect(f.closed).toHaveBeenCalledTimes(1);
    revision = "second";
    await service.inspect();
    expect(f.launch).toHaveBeenCalledTimes(2);
    await service.previewConfig(f.root, { values: {} });
    expect(f.closed).toHaveBeenCalledTimes(2);
    revision = "";
    expect((await service.inspect()).authStatus?.kind).toBe("none");
  } finally {
    await service.close();
    await f.dispose();
  }
});

it("OpenCode 根据当前 CLI 的连接列表启用，空列表和异常输出不能放行", async () => {
  const f = await fixture();
  const runtime = new AcpRuntime(
    f.root,
    withStorageCatalog({
      catalog: () => Promise.reject(new Error("测试不应访问任务目录")),
    }),
    f.launch,
  );
  const path = join(f.root, "connections.json");
  const config = {
    engine: "acp-opencode" as const,
    name: "OpenCode",
    command: process.execPath,
    args: [
      "-e",
      `if(process.argv.slice(1).join(" ") !== "auth list --format json") process.exit(1);
      process.stdout.write(require("node:fs").readFileSync(process.env.LIST_FILE))`,
      "acp",
    ],
    env: { LIST_FILE: path },
    enabled: true,
  };
  try {
    await runtime.catalog.configure({ ...config, enabled: false });
    await writeFile(path, "[]");
    await expect(runtime.catalog.configure(config)).rejects.toThrow("请先登录");
    await writeFile(
      path,
      JSON.stringify([
        { id: "openai", connections: [{ type: "credential", status: { status: "needs_auth" } }] },
      ]),
    );
    await expect(runtime.catalog.configure(config)).rejects.toThrow("请先登录");
    await writeFile(
      path,
      JSON.stringify([{ id: "openai", connections: [{ type: "credential", label: "private" }] }]),
    );
    await runtime.catalog.configure(config);
    expect(await runtime.catalog.command(config.engine)).toMatchObject({
      command: process.execPath,
    });
    const profile = await runtime.agents[config.engine]?.inspect();
    expect(profile?.authStatus).toEqual({ kind: "external", label: "OpenCode" });
    await writeFile(path, "invalid");
    await expect(runtime.catalog.configure(config)).rejects.toThrow("请先登录");
  } finally {
    await runtime.close();
    await f.dispose();
  }
});

it("CodeFree O 在浏览模型后沿用同一个项目进程建立聊天会话", async () => {
  const f = await fixture();
  const auth = join(f.root, ".codefree-o", ".local", "share");
  const store = withStorageCatalog({
    catalog: () => Promise.reject(new Error("测试不应写入任务目录")),
  });
  const runtime = new AcpRuntime(f.root, store, f.launch);
  const scope = {
    id: "temporary",
    rootPath: f.root,
    kind: "temporary" as const,
    runtimeWorkspaceRoots: [f.root],
  };
  try {
    await mkdir(auth, { recursive: true });
    await writeFile(join(auth, "codefree.json"), "{}");
    const engine = "acp-codefree-o";
    const registration = {
      engine,
      command: "codefree-o",
      args: ["acp"],
      name: "CodeFree O",
      enabled: true,
      env: { OPENCODE_TEST_HOME: f.root },
    };
    await mkdir(runtime.catalog.directory, { recursive: true });
    const file = join(runtime.catalog.directory, engine + ".json");
    await writeFile(file, JSON.stringify(registration));
    const agent = runtime.agents[engine];
    if (!agent) throw new Error("缺少测试 Agent");
    await agent.previewConfig(f.root, { values: {} }, undefined, scope);
    const provider = runtime.forScope(scope);
    const task = await provider.startTask({ engine, ephemeral: true });
    await provider.readTask(task.id);
    expect(f.launch).toHaveBeenCalledOnce();
    expect(f.launch.mock.calls[0]?.[1]).toEqual(scope);
    expect(f.closed).toHaveBeenCalledTimes(1);
    // 模拟另一宿主停用，已建立的项目连接也不能用于后续请求。
    await writeFile(file, JSON.stringify({ ...registration, enabled: false }));
    await expect(
      runtime.generateText(engine, f.root, "test", undefined, new AbortController().signal),
    ).rejects.toThrow("启用");
  } finally {
    await runtime.close();
    await f.dispose();
  }
});

it("CodeFree O 在项目 ACP 会话预热期间返回独立的模型列表", async () => {
  const f = await fixture();
  const ready = Promise.withResolvers<undefined>();
  const started = vi.fn();
  async function projectPreview<T>(
    scope: AgentTaskScope,
    run: (connection: AcpConnection) => Promise<T>,
  ) {
    started();
    await ready.promise;
    const handle = await f.launch("acp-codefree-o", scope, {});
    try {
      return await run(handle.connection);
    } finally {
      await handle.close();
    }
  }
  const scope = {
    id: "temporary",
    kind: "temporary" as const,
    rootPath: f.root,
    runtimeWorkspaceRoots: [f.root],
  };
  const readModels = vi.fn(() => Promise.resolve([{ value: "codefree/b", name: "b" }]));
  const service = new AcpAgentService(
    "acp-codefree-o",
    f.root,
    f.store,
    f.launch,
    undefined,
    undefined,
    () => Promise.resolve("credential"),
    projectPreview,
    readModels,
  );
  try {
    const warming = service.previewConfig(
      f.root,
      { values: {}, includeCommands: true },
      undefined,
      scope,
    );
    const catalog = service.previewConfig(f.root, { values: {} }, undefined, scope);
    await vi.waitFor(() => {
      expect(readModels).toHaveBeenCalledOnce();
    });
    await expect(catalog).resolves.toMatchObject({
      configOptions: [
        {
          id: "model",
          category: "model",
          options: [{ value: "codefree/b", name: "b" }],
        },
      ],
    });
    expect(started).toHaveBeenCalledOnce();
    ready.resolve(undefined);
    await expect(warming).resolves.toMatchObject({ values: { model: "a", effort: "low" } });
  } finally {
    ready.resolve(undefined);
    await service.close();
    await f.dispose();
  }
});

it("认证问卷只交给同一连接、同一 RPC 和发起认证的操作", async () => {
  const f = await fixture();
  const attemptId = "7f520c60-48ea-4546-91fb-54281741f75c";
  const received = Promise.withResolvers<acp.CreateElicitationResponse>();
  f.authenticate.mockImplementationOnce(async ({ client, requestId }) => {
    if (typeof requestId !== "number") throw new Error("缺少原始请求 ID");
    const form = {
      mode: "form",
      message: "选择区域",
      requestedSchema: { type: "object" },
    } as const;
    await expect(
      client.request(acp.methods.client.elicitation.create, { ...form, requestId: requestId + 1 }),
    ).resolves.toEqual({ action: "cancel" });
    const result = await client.request(acp.methods.client.elicitation.create, {
      ...form,
      requestId,
    });
    received.resolve(result);
    return {};
  });
  const login = f.service.authenticate("login", undefined, undefined, attemptId);
  void login.catch(() => undefined);
  try {
    await vi.waitFor(() => {
      expect(f.service.authElicitation({ attemptId })).toHaveLength(1);
    });
    const [question] = f.service.authElicitation({ attemptId });
    if (!question) throw new Error("缺少问卷");
    const other = "f7d719a0-0b97-4174-8c35-e049f9a71c4c";
    expect(f.service.authElicitation({ attemptId: other })).toEqual([]);
    expect(() =>
      f.service.authElicitation({
        attemptId: other,
        requestId: question.requestId,
        resolution: { action: "accept", content: {} },
      }),
    ).toThrow();
    f.service.authElicitation({
      attemptId,
      requestId: question.requestId,
      resolution: { action: "accept", content: {} },
    });
    await expect(received.promise).resolves.toEqual({ action: "accept", content: {} });
    await expect(login).resolves.toEqual({});
    expect(f.service.authElicitation({ attemptId })).toEqual([]);
  } finally {
    await f.dispose();
  }
});

it("ACP 配置写入及迁移保留旧配置原文，旧版后续修改也不被第二次导入覆盖", async () => {
  const f = await fixture();
  const directory = join(f.root, "engines", "acp", "settings");
  const store = new AcpSettingsStore(directory);
  const service = new AcpAgentService("claude", directory, store, f.launch);
  const files = [
    "agent-settings.json",
    ".codex/config.toml",
    ".claude/settings.json",
    "engines/claude/settings.json",
  ];
  const before = files.map((path, index) =>
    path.endsWith("toml")
      ? '# preserve comments\nmodel = "legacy-model"\n'
      : JSON.stringify({ model: "a", reasoningEffort: "low", legacyExtra: index }) + "\n",
  );
  try {
    for (const [index, path] of files.entries()) {
      const target = join(f.root, path);
      await mkdir(join(target, ".."), { recursive: true });
      const content = before[index];
      if (content === undefined) throw new Error("缺少旧配置夹具");
      await writeFile(target, content);
    }
    await store.importLegacy("claude", { model: "a", reasoningEffort: "low" });
    f.transformOptions.mockImplementation((_id, options) => [
      ...options,
      ...(options.some((option) => option.id === "future-mode")
        ? []
        : [
            {
              id: "future-mode",
              name: "新布尔配置",
              type: "boolean" as const,
              currentValue: false,
            },
          ]),
    ]);
    await service.setDefaultConfig("model", "b");
    await service.setDefaultConfig("future-mode", true);
    expect((await store.read("claude")).values["future-mode"]).toBe(true);
    for (const [index, path] of files.entries())
      expect(await readFile(join(f.root, path), "utf8")).toBe(before[index]);
    await writeFile(join(f.root, "agent-settings.json"), '{"model":"old-version-updated"}\n');
    await store.importLegacy("claude", { model: "old-version-updated" });
    expect((await store.read("claude")).values["model"]).toBe("b");
    expect(await readFile(join(f.root, "agent-settings.json"), "utf8")).toBe(
      '{"model":"old-version-updated"}\n',
    );
  } finally {
    await service.close();
    await f.dispose();
  }
});

it("认证仅调用公布的 agent 方法，终端认证与失败不得伪装成功", async () => {
  const f = await fixture();
  try {
    expect(f.launch).not.toHaveBeenCalled();
    expect(await f.service.inspect()).toMatchObject({
      engine: "claude",
      protocolVersion: 1,
      providerConfiguration: true,
      authMethods: [
        { id: "login" },
        { id: "api-key" },
        { id: "fail" },
        { id: "terminal", type: "terminal" },
      ],
    });
    await expect(f.service.authenticate("missing")).rejects.toThrow("认证方式");
    await expect(f.service.authenticate("terminal")).rejects.toThrow("终端");
    expect(f.authenticate).not.toHaveBeenCalled();
    await expect(f.service.authenticate("fail")).rejects.toThrow();
    await expect(f.service.authenticate("login")).resolves.toEqual({});
    expect(f.authenticate.mock.calls.at(-1)?.[0].params).toEqual({ methodId: "login" });
  } finally {
    await f.dispose();
  }
});

it("单项模型切换消费完整响应，失效依赖保留原值，不重送旧思考档位", async () => {
  const f = await fixture();
  try {
    await f.service.updateDefaults({ model: "b", effort: "high" });
    f.transformOptions.mockImplementation((id, options) =>
      id === "model" && options[0]?.currentValue === "a"
        ? options.filter((option) => option.id !== "effort")
        : options,
    );
    const result = await f.service.setDefaultConfig("model", "a");
    expect(result.defaults).toEqual({ model: "a" });
    expect(result.configOptions.map((option) => option.id)).toEqual(["model"]);
    expect(result.unmappedLegacy).toContain("effort");
    expect(await f.store.read("claude")).toMatchObject({
      values: { model: "a" },
      retainedValues: { effort: "high" },
    });
    expect(JSON.stringify(result)).not.toContain('"effort":"high"');
    expect((await f.service.readDefaults()).unmappedLegacy).toContain("effort");
  } finally {
    await f.dispose();
  }
});

it("单项布尔变更保留 false，未知选项与关闭失败不覆盖原设置", async () => {
  const f = await fixture();
  try {
    f.transformOptions.mockImplementation((_id, options) => [
      ...options,
      { id: "enabled", name: "开关", type: "boolean", currentValue: false },
    ]);
    await f.service.updateDefaults({ model: "b" });
    expect((await f.service.setDefaultConfig("enabled", false)).defaults).toEqual({
      model: "b",
      enabled: false,
    });
    const before = await f.store.read("claude");
    await expect(f.service.setDefaultConfig("unknown", true)).rejects.toThrow("配置");
    expect(await f.store.read("claude")).toEqual(before);
    f.closed.mockImplementationOnce(() => {
      throw new Error("关闭失败");
    });
    await expect(f.service.setDefaultConfig("model", "a")).rejects.toThrow();
    expect(await f.store.read("claude")).toEqual(before);
  } finally {
    await f.dispose();
  }
});

it("单项保存遇到另一宿主更新时拒绝覆盖并保留新配置", async () => {
  const f = await fixture();
  try {
    await f.service.updateDefaults({ model: "b" });
    const update = f.store.update.bind(f.store);
    const spy = vi.spyOn(f.store, "update").mockImplementationOnce(async (engine, change) => {
      await update(engine, (current) => ({ ...current, values: { model: "a", effort: "low" } }));
      return update(engine, change);
    });
    await expect(f.service.setDefaultConfig("effort", "high")).rejects.toThrow("已变化");
    spy.mockRestore();
    expect((await f.store.read("claude")).values).toEqual({ model: "a", effort: "low" });
  } finally {
    await f.dispose();
  }
});

it("ACP 原始配置 ID 使用记录键语义，保留特殊键的布尔值", async () => {
  const f = await fixture();
  try {
    f.transformOptions.mockImplementation((_id, options) => [
      ...options,
      { id: "__proto__", name: "扩展开关", type: "boolean", currentValue: false },
    ]);
    await f.service.updateDefaults({ model: "b" });
    const result = await f.service.setDefaultConfig("__proto__", false);
    expect(Object.hasOwn(result.defaults, "__proto__")).toBe(true);
    expect(result.defaults["__proto__"]).toBe(false);
    expect(Object.hasOwn((await f.store.read("claude")).values, "__proto__")).toBe(true);
  } finally {
    await f.dispose();
  }
});

it("默认值按 agent 更新后的完整选项校验并持久化，失败不覆盖保存值", async () => {
  const f = await fixture();
  try {
    const result = await f.service.updateDefaults({ effort: "high", model: "b" });
    expect(result.defaults).toEqual({ model: "b", effort: "high" });
    expect(f.applied.mock.calls).toEqual([
      ["model", "b"],
      ["effort", "high"],
    ]);
    expect(f.closed).toHaveBeenCalledOnce();
    await expect(f.service.updateDefaults({ model: "missing" })).rejects.toBeInstanceOf(
      AgentModelUnavailableError,
    );
    expect((await f.service.readDefaults()).defaults).toEqual({ model: "b", effort: "high" });
    expect((await new AcpSettingsStore(f.root).read("claude")).values).toEqual({
      model: "b",
      effort: "high",
    });
    if (process.platform !== "win32")
      expect((await stat(join(f.root, "claude.json"))).mode & 0o777).toBe(0o600);
  } finally {
    await f.dispose();
  }
});

it("迁移保留完整旧记录，不泄漏到公开设置，重复迁移不覆盖后续选择", async () => {
  const f = await fixture();
  try {
    await f.store.importLegacy("claude", {
      model: "a",
      reasoningEffort: "low",
      apiKey: "legacy-secret",
      unknown: 7,
    });
    const first = await f.service.readDefaults();
    expect(first.defaults).toEqual({ model: "a", effort: "low" });
    expect(first.unmappedLegacy).toEqual(["apiKey", "unknown"]);
    expect(JSON.stringify(first)).not.toContain("legacy-secret");
    await f.service.updateDefaults({ model: "b" });
    await f.store.importLegacy("claude", { model: "a", apiKey: "changed" });
    expect((await f.service.readDefaults()).defaults["model"]).toBe("b");
    expect(await readFile(join(f.root, "claude.json"), "utf8")).toContain("legacy-secret");
  } finally {
    await f.dispose();
  }
});

it("无需先打开设置页，新会话直接应用迁移默认值", async () => {
  const f = await fixture();
  const runtime = new AcpRuntime(
    f.root,
    withStorageCatalog({ catalog: () => Promise.reject(new Error("辅助会话不访问目录")) }),
    f.launch,
  );
  try {
    await runtime.settings.importLegacy("claude", { model: "b", reasoningEffort: "high" });
    const provider = runtime.forTemporary(f.root) as EngineProjectRouter;
    expect((await provider.listModels()).data).toHaveLength(2);
    // 默认模型是 Codex；按引擎请求以确认两者不会相互借用配置。
    expect(f.applied).not.toHaveBeenCalled();
    await provider.listModels("claude");
    expect(f.applied).toHaveBeenCalledWith("model", "b");
    expect(f.applied).toHaveBeenCalledWith("effort", "high");
  } finally {
    await runtime.close();
    await f.dispose();
  }
});

it("设置会话关闭失败时不提交默认值，关闭服务拒绝已排队操作", async () => {
  const f = await fixture();
  try {
    f.closed.mockImplementationOnce(() => {
      throw new Error("关闭失败");
    });
    await expect(f.service.updateDefaults({ model: "b" })).rejects.toThrow();
    expect((await f.store.read("claude")).values).toEqual({});
    const queued = f.service.inspect();
    const rejected = expect(queued).rejects.toThrow("关闭");
    await f.service.close();
    await rejected;
    await expect(f.service.readDefaults()).rejects.toThrow("关闭");
  } finally {
    await f.dispose();
  }
});

it("已保存的选项失效时仍可查看并修正设置，提交继续拒绝无效默认值", async () => {
  const f = await fixture();
  try {
    await f.store.update("claude", (saved) => ({
      ...saved,
      configured: true,
      values: { model: "removed" },
    }));
    expect(await f.service.readDefaults()).toMatchObject({
      defaults: { model: "removed" },
      invalidDefaults: ["model"],
      configOptions: projectAcpConfig(initial),
    });
    await expect(f.service.updateDefaults({ model: "removed" })).rejects.toBeInstanceOf(
      AgentModelUnavailableError,
    );
    expect(await f.service.updateDefaults({})).toMatchObject({ defaults: {}, invalidDefaults: [] });
  } finally {
    await f.dispose();
  }
});

it("取消认证回收独立连接且不阻塞后续设置，预先取消不启动 agent", async () => {
  const f = await fixture();
  const controller = new AbortController();
  controller.abort();
  try {
    await expect(f.service.authenticate("login", controller.signal)).rejects.toThrow();
    expect(f.launch).not.toHaveBeenCalled();
    const active = new AbortController();
    f.authenticate.mockImplementationOnce(
      ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              resolve({});
            },
            { once: true },
          );
        }),
    );
    const pending = f.service.authenticate("login", active.signal);
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => {
      expect(f.authenticate).toHaveBeenCalledOnce();
    });
    active.abort();
    await rejected;
    await expect(f.service.inspect()).resolves.toMatchObject({ engine: "claude" });
    expect(f.launch).toHaveBeenCalledTimes(2);
  } finally {
    await f.dispose();
  }
});

it("供应商设置经公共服务保存，新项目连接先恢复配置再创建会话", async () => {
  const f = await fixture();
  const runtime = new AcpRuntime(
    f.root,
    withStorageCatalog({ catalog: () => Promise.reject(new Error("不访问目录")) }),
    f.launch,
  );
  const config = {
    providerId: "main",
    apiType: "openai",
    baseUrl: "https://gateway.example",
    headers: { authorization: "Bearer secret" },
  };
  try {
    await expect(f.service.providers.configure(config)).resolves.toMatchObject({
      restartRequired: false,
    });
    await runtime.settings.update("claude", (saved) => ({ ...saved, providers: { main: config } }));
    f.routingSet.mockClear();
    await (runtime.forTemporary(f.root) as EngineProjectRouter).listModels("claude");
    expect(f.routingSet).toHaveBeenCalledOnce();
    await runtime.releaseProject("temporary");
    await runtime.settings.update("claude", (saved) => ({
      ...saved,
      providers: { main: { ...config, apiType: "unsupported" } },
    }));
    await expect(
      (runtime.forTemporary(f.root) as EngineProjectRouter).listModels("claude"),
    ).rejects.toThrow("协议");
  } finally {
    await runtime.close();
    await f.dispose();
  }
});

it.each(
  (["newSession", "setConfigOption", "closeSession", "cleanup"] as const).flatMap((stage) =>
    (["claude", "acp-test"] as const).map((engine) => ({ stage, engine })),
  ),
)("$engine 取消卡在 $stage 的预览会回收连接并解除后续设置等待", async ({ stage, engine }) => {
  const f = await fixture();
  const entered = Promise.withResolvers<undefined>();
  const blocked = Promise.withResolvers<never>();
  const released = vi.fn();
  const launch: AcpAgentLauncher = async (...args) => {
    const handle = await f.launch(...args);
    if (f.launch.mock.calls.length === 1) {
      // 模拟 Agent 永不响应；即使关闭进程也不主动完成这个 Promise。
      vi.spyOn(
        handle.connection,
        stage === "cleanup" ? "newSession" : stage,
      ).mockImplementationOnce(() => {
        entered.resolve(undefined);
        return blocked.promise;
      });
      const close = handle.close.bind(handle);
      handle.close = async () => {
        released();
        await close();
        if (stage === "cleanup") await blocked.promise;
      };
    }
    return handle;
  };
  const service = new AcpAgentService(engine, f.root, f.store, launch);
  const controller = new AbortController();
  let outcome: unknown;
  const pending = service
    .previewConfig(f.root, { values: { model: "b" } }, controller.signal)
    .catch((error: unknown) => {
      outcome = error;
    });
  try {
    await entered.promise;
    const defaults = service.readDefaults();
    controller.abort();
    await vi.waitFor(
      () => {
        expect(outcome).toBeInstanceOf(DOMException);
      },
      { timeout: 2_000 },
    );
    expect(released).toHaveBeenCalledOnce();
    await expect(defaults).resolves.toMatchObject({ defaults: {} });
    await expect(service.authenticate("login")).resolves.toEqual({});
    // 让旧预览在新连接已可用后才失败，验证迟到清理不会回收新连接。
    blocked.reject(new Error("迟到的旧请求失败"));
    await expect(service.readDefaults()).resolves.toMatchObject({ defaults: {} });
    expect(f.launch).toHaveBeenCalledTimes(2);
    expect((await f.store.read(engine)).values).toEqual({});
  } finally {
    blocked.reject(new Error("结束测试中的挂起请求"));
    await pending;
    await service.close();
    await f.dispose();
  }
});

it.each(["launch", "restore"] as const)(
  "取消卡在 %s 的预览后回收迟到句柄，且不影响新设置连接",
  async (stage) => {
    const f = await fixture();
    const entered = Promise.withResolvers<undefined>();
    const unblock = Promise.withResolvers<undefined>();
    const released = vi.fn();
    const launch: AcpAgentLauncher = async (...args) => {
      const handle = await f.launch(...args);
      if (f.launch.mock.calls.length === 1) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          released();
          await close();
        };
        if (stage === "launch") {
          entered.resolve(undefined);
          await unblock.promise;
        }
      }
      return handle;
    };
    if (stage === "restore") {
      const inspect = f.store.inspect.bind(f.store);
      vi.spyOn(f.store, "inspect").mockImplementationOnce(async (...args) => {
        entered.resolve(undefined);
        await unblock.promise;
        return inspect(...args);
      });
    }
    const service = new AcpAgentService("claude", f.root, f.store, launch);
    const controller = new AbortController();
    let outcome: unknown;
    const pending = service
      .previewConfig(f.root, { values: {} }, controller.signal)
      .catch((error: unknown) => {
        outcome = error;
      });
    try {
      await entered.promise;
      controller.abort();
      await vi.waitFor(
        () => {
          expect(outcome).toBeInstanceOf(DOMException);
        },
        { timeout: 2_000 },
      );
      await expect(service.readDefaults()).resolves.toMatchObject({ defaults: {} });
      unblock.resolve(undefined);
      await vi.waitFor(() => {
        expect(released).toHaveBeenCalledOnce();
      });
      await expect(service.readDefaults()).resolves.toMatchObject({ defaults: {} });
      expect(f.launch).toHaveBeenCalledTimes(2);
    } finally {
      unblock.resolve(undefined);
      await pending;
      await service.close();
      await f.dispose();
    }
  },
);

it("预先取消预览不会启动 Agent", async () => {
  const f = await fixture();
  try {
    await expect(
      f.service.previewConfig(f.root, { values: {} }, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(f.launch).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it("草稿服务协商完成后全局私有设置字节不变", async () => {
  const f = await fixture();
  try {
    await f.service.updateDefaults({ model: "a", effort: "low" });
    const before = JSON.stringify(await f.store.read("claude"));
    const write = vi.spyOn(f.store, "update");
    const result = await f.service.previewConfig(f.root, { values: { model: "b" } });
    expect(result.values["model"]).toBe("b");
    expect(JSON.stringify(await f.store.read("claude"))).toBe(before);
    expect(write).not.toHaveBeenCalled();
    expect(f.closed).toHaveBeenCalledTimes(2);
    const controller = new AbortController();
    f.transformOptions.mockImplementationOnce((_id, options) => {
      controller.abort();
      return options;
    });
    await expect(
      f.service.previewConfig(f.root, { values: { model: "b" } }, controller.signal),
    ).rejects.toThrow();
    // 取消直接回收专用传输，不再等待 Agent 确认 session/close。
    expect(f.closed).toHaveBeenCalledTimes(2);
    await f.service.readDefaults();
    expect(f.launch).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it("自动检测原生 API Key，显式刷新重读外部登录状态且不创建会话", async () => {
  const status = vi
    .fn()
    .mockReturnValueOnce({
      kind: "api_key",
      label: "Anthropic API key",
      detail: "ANTHROPIC_API_KEY",
    })
    .mockReturnValue({ kind: "none", label: "Not logged in" });
  const f = await fixture(status);
  try {
    expect((await f.service.inspect()).authStatus).toEqual({
      kind: "api_key",
      label: "Anthropic API key",
      detail: "ANTHROPIC_API_KEY",
    });
    expect((await f.service.inspect()).authStatus?.kind).toBe("none");
    expect(f.launch).toHaveBeenCalledTimes(2);
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.closed).not.toHaveBeenCalled();
    expect(f.applied).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it("Antigravity 未推送身份时通过临时会话确认登录，刷新可发现登出", async () => {
  const f = await fixture();
  const catalog = withStorageCatalog({
    catalog: () => Promise.reject(new Error("探测仅登记后台会话")),
  });
  const engine = "acp-antigravity-acp";
  const agent = new AcpAgentService(engine, f.root, f.store, f.launch, catalog);
  const requireAuth = () => {
    throw acp.RequestError.authRequired();
  };
  f.open
    .mockImplementationOnce(requireAuth)
    .mockImplementationOnce((sessionId) => ({
      sessionId,
      _meta: { antigravity: { tier: { id: "free-tier" } } },
    }))
    .mockImplementationOnce(requireAuth)
    .mockImplementationOnce(() => {
      throw new acp.RequestError(-32603, "网络故障");
    });
  try {
    expect((await agent.inspect()).authStatus?.kind).toBe("none");
    await agent.authenticate("login");
    expect((await agent.inspect()).authStatus).toEqual({
      kind: "account",
      label: "Google Antigravity",
    });
    expect(await catalog.catalog("acp.session.background.list", { engine })).toEqual([
      "settings-2",
    ]);
    expect(f.closed).toHaveBeenCalledOnce();
    expect((await agent.inspect()).authStatus?.kind).toBe("none");
    await expect(agent.inspect()).rejects.toThrow("网络故障");
    expect(f.authenticate).toHaveBeenCalledOnce();
  } finally {
    await agent.close();
    await f.dispose();
  }
});

it("Antigravity 设置快照通过一个临时会话验证身份并读取选项", async () => {
  const f = await fixture();
  const engine = "acp-antigravity-acp";
  const catalog = withStorageCatalog({
    catalog: () => Promise.reject(new Error("后台历史导入失败")),
  });
  const agent = new AcpAgentService(engine, f.root, f.store, f.launch, catalog);
  try {
    const snapshot = await agent.readSettingsSnapshot(new AbortController().signal);
    expect(snapshot.profile.authStatus?.kind).toBe("external");
    expect(snapshot.defaults?.configOptions.map(({ id }) => id)).toEqual(["model", "effort"]);
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.closed).toHaveBeenCalledOnce();
    expect(await catalog.catalog("acp.session.background.list", { engine })).toEqual([
      "settings-1",
    ]);
    f.closed.mockImplementationOnce(() => {
      throw new Error("关闭失败");
    });
    await expect(agent.readSettingsSnapshot(new AbortController().signal)).resolves.toMatchObject({
      defaults: { configOptions: [expect.objectContaining({ id: "model" }), expect.any(Object)] },
    });
  } finally {
    await agent.close();
    await f.dispose();
  }
});

it("API Key 必须随提交传到官方认证扩展，不能只发送 methodId", async () => {
  const f = await fixture();
  try {
    await expect(
      f.service.authenticate("login", undefined, { apiKey: "test-key" }),
    ).rejects.toThrow("API Key");
    expect(f.authenticate).not.toHaveBeenCalled();
    await f.service.authenticate("api-key", undefined, { apiKey: "test-key" });
    expect(f.authenticate.mock.calls.at(-1)?.[0].params).toMatchObject({
      methodId: "api-key",
      _meta: { "api-key": { apiKey: "test-key" } },
    });
    f.authenticate.mockImplementationOnce(() => {
      throw new Error("rejected test-key");
    });
    await expect(
      f.service.authenticate("api-key", undefined, { apiKey: "test-key" }),
    ).rejects.toThrow(/^API Key 认证失败$/);
  } finally {
    await f.dispose();
  }
});

it("第三方 Agent 即使公布同名认证方式也不能接收私有密钥扩展", async () => {
  const f = await fixture();
  const service = new AcpAgentService("acp-opencode", f.root, f.store, f.launch);
  try {
    await expect(
      service.authenticate("api-key", undefined, { apiKey: "test-key" }),
    ).rejects.toThrow("API Key");
    expect(f.authenticate).not.toHaveBeenCalled();
    expect((await service.inspect()).authMethods.map((method) => method.id)).not.toContain(
      "api-key",
    );
  } finally {
    await service.close();
    await f.dispose();
  }
});

it("当前连接优先展示应用覆盖，不被原生账号状态误标，且不回传密钥", async () => {
  const f = await fixture();
  const service = new AcpAgentService("claude", f.root, f.store, f.launch, undefined, () =>
    Promise.resolve({
      baseUrl: "https://native.example",
      apiType: "openai",
      headers: { Authorization: "Bearer native-secret" },
    }),
  );
  try {
    const native = await service.inspect();
    expect(native.connection).toMatchObject({
      source: "native",
      baseUrl: "https://native.example",
      hasCredentials: true,
    });
    await service.providers.configure({
      providerId: "main",
      apiType: "openai",
      baseUrl: "https://app.example",
      headers: { Authorization: "Bearer app-secret" },
    });
    const active = await service.inspect();
    expect(active.connection).toEqual({
      source: "application",
      providerId: "main",
      apiType: "openai",
      baseUrl: "https://app.example",
      hasCredentials: true,
    });
    expect(JSON.stringify(active)).not.toContain("app-secret");
  } finally {
    await service.close();
    await f.dispose();
  }
});

it("读取与联动预览不落盘，只有显式保存才创建用户配置", async () => {
  const f = await fixture();
  try {
    const path = join(f.store.directory, "claude.json");
    await f.service.inspect();
    await f.service.readDefaults();
    const preview = await f.service.previewConfig(f.root, {
      values: {},
      change: { configId: "model", value: "b" },
    });
    expect(preview.values["model"]).toBe("b");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await f.service.updateDefaults(preview.values);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      configured: true,
      values: { model: "b" },
    });
  } finally {
    await f.dispose();
  }
});

it("标准额度通知优先于迟到的查询结果，按真实窗口换算剩余比例", async () => {
  const f = await fixture(undefined, "standard");
  try {
    expect(await f.service.readQuota()).toEqual({
      fiveHour: 0,
      sevenDay: 75,
      meters: [{ label: "月度", remaining: 90 }],
      reason: null,
    });
    expect(f.open).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it.each([true, false])("第三方额度仅使用握手声明的读取能力（%s）", async (enabled) => {
  const f = await fixture(undefined, enabled);
  try {
    expect(await f.service.readQuota()).toMatchObject(
      enabled ? { fiveHour: 5, sevenDay: 80 } : { reason: "UNSUPPORTED" },
    );
  } finally {
    await f.dispose();
  }
});

it("Antigravity 额度请求直接返回不支持，无需启动 Agent", async () => {
  const f = await fixture(undefined, true);
  const runtime = new AcpRuntime(
    f.root,
    withStorageCatalog({ catalog: () => Promise.reject(new Error("额度查询不访问目录")) }),
    f.launch,
  );
  try {
    expect(await runtime.agents["acp-antigravity-acp"]?.readQuota()).toEqual({
      fiveHour: null,
      sevenDay: null,
      meters: [],
      reason: "UNSUPPORTED",
    });
    expect(f.launch).not.toHaveBeenCalled();
  } finally {
    await runtime.close();
    await f.dispose();
  }
});

it("关闭 Agent 后拒绝额度、身份和预览请求，清理连接并允许重新启用", async () => {
  const f = await fixture(() => ({ kind: "account", label: "Claude" }), "standard");
  const runtime = new AcpRuntime(
    f.root,
    withStorageCatalog({
      catalog: () => Promise.reject(new Error("意外访问任务目录")),
    }),
    f.launch,
  );
  const registration = {
    engine: "claude" as const,
    name: "Claude",
    command: "claude",
    args: [],
    enabled: false,
  };
  const service = runtime.agents.claude;
  const environment = vi.spyOn(runtime.catalog, "launchEnvironment");
  try {
    await runtime.catalog.configure(registration);
    await runtime.catalog.configure({ ...registration, enabled: true });
    const first = f.launch.mock.results[0];
    if (first?.type !== "return") throw new Error("未建立设置连接");
    const handle = await first.value;
    await runtime.catalog.configure(registration);
    f.launch.mockClear();
    await expect(service.readQuota()).rejects.toThrow("启用");
    await expect(service.inspect()).rejects.toThrow("启用");
    await expect(service.previewConfig(f.root, { values: {} })).rejects.toThrow("启用");
    await expect(service.readDefaults()).rejects.toThrow("启用");
    await expect(runtime.agents.startupConfig.read("claude")).resolves.toBeNull();
    await expect(runtime.agents.startupConfig.settings?.refresh("claude")).rejects.toThrow("启用");
    expect(environment).not.toHaveBeenCalled();
    expect(f.launch).not.toHaveBeenCalled();
    expect(handle.connection.transport.signal.aborted).toBe(true);
    await runtime.catalog.configure({ ...registration, enabled: true });
    await expect(service.readQuota()).resolves.toMatchObject({ reason: null });
  } finally {
    await runtime.close();
    await f.dispose();
  }
});

it("恢复网关失败时仍能编辑供应商，修复前不创建默认会话", async () => {
  const f = await fixture();
  const previous = {
    providerId: "main",
    apiType: "openai",
    baseUrl: "https://offline.example",
    headers: { Authorization: "Bearer old-secret" },
  };
  try {
    await f.store.update("claude", (s) => ({ ...s, providers: { main: previous } }));
    f.routingSet.mockImplementation(
      ({ params }: acp.AgentRequestContext<acp.SetProviderRequest>) => {
        if (params.baseUrl === previous.baseUrl) throw acp.RequestError.internalError();
        return {};
      },
    );
    const snapshot = await f.service.readSettingsSnapshot(new AbortController().signal);
    expect(snapshot.profile).toMatchObject({
      providerRestoreFailed: true,
      connection: { baseUrl: previous.baseUrl },
    });
    expect(JSON.stringify(snapshot)).not.toContain("old-secret");
    expect(snapshot.defaults).toBeUndefined();
    expect((await f.service.providers.list()).providers[0]?.providerId).toBe("main");
    await expect(f.service.readDefaults()).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled();
    await expect(f.service.providers.configure(previous)).rejects.toThrow();
    expect((await f.store.inspect("claude")).providers?.["main"]).toEqual(previous);
    const next = { providerId: "main", apiType: "openai", baseUrl: "https://fixed.example" };
    await f.service.providers.configure(next);
    expect((await f.store.inspect("claude")).providers?.["main"]).toEqual({ ...next, headers: {} });
    const repaired = await f.service.inspect();
    expect(repaired.providerRestoreFailed).toBeUndefined();
    expect(repaired.connection?.baseUrl).toBe(next.baseUrl);
  } finally {
    await f.dispose();
  }
});
