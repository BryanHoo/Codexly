import { expect, it, vi } from "vitest";
import { AcpAgentInstallError, type AcpAgentServices } from "@codexly/core";
import type { AcpAuthElicitationRequest, AcpAuthElicitationResponse } from "@codexly/protocol";
import { createCodexlyServer } from "./app.js";
import { createProvider, createServerOptions, closeCallbacks } from "./app-all.test-support.js";

const profile = {
  engine: "claude" as const,
  protocolVersion: 1,
  authStatus: { kind: "api_key" as const, label: "Anthropic API key", detail: "ANTHROPIC_API_KEY" },
  authMethods: [{ id: "login", name: "登录" }],
};
const defaults = {
  configOptions: [{ id: "enabled", name: "开关", type: "boolean" as const, currentValue: false }],
  defaults: { enabled: false },
  unmappedLegacy: [],
  invalidDefaults: [],
};
it("Web 认证问卷仅向指定引擎转发已校验的操作和回答", async () => {
  const attemptId = "1887581d-2014-474d-9ee9-eb19e74e95d7";
  const authElicitation = vi.fn(
    (_input: AcpAuthElicitationRequest): AcpAuthElicitationResponse => [],
  );
  const service = {
    inspect: () => Promise.resolve(profile),
    readDefaults: () => Promise.resolve(defaults),
    updateDefaults: () => Promise.resolve(defaults),
    setDefaultConfig: () => Promise.resolve(defaults),
    authenticate: () => Promise.resolve({}),
  };
  const app = await createCodexlyServer({
    ...createServerOptions(createProvider().provider),
    acpAgents: { codex: service, claude: { ...service, authElicitation } },
  });
  closeCallbacks.push(() => app.close());
  const url = "/v1/acp/agents/claude/authenticate/elicitation";
  const answer = {
    attemptId,
    requestId: "test-form",
    resolution: { action: "accept", content: { region: "cn" } },
  };
  const response = await app.inject({ method: "POST", url, payload: answer });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toEqual([]);
  expect(authElicitation).toHaveBeenCalledExactlyOnceWith(answer);
  const unbound = await app.inject({
    method: "POST",
    url,
    payload: { ...answer, attemptId: "foreign" },
  });
  expect(unbound.statusCode).toBe(400);
  expect(authElicitation).toHaveBeenCalledOnce();
});
it("服务装配直接使用运行时公布的 ACP 服务端口，无需另注入供应商适配器", async () => {
  const base = createServerOptions(createProvider().provider);
  const service = {
    inspect: () => Promise.resolve(profile),
    readDefaults: () => Promise.resolve(defaults),
    updateDefaults: () => Promise.resolve(defaults),
    setDefaultConfig: () => Promise.resolve(defaults),
    authenticate: () => Promise.resolve({}),
  };
  const app = await createCodexlyServer({
    ...base,
    provider: { ...base.provider, acpAgents: { codex: service, claude: service } },
  });
  closeCallbacks.push(() => app.close());
  const response = await app.inject({ method: "GET", url: "/v1/acp/agents/claude" });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual(profile);
});
it("ACP 路由独立选择引擎、保留布尔值，并为认证与设置保持幂等", async () => {
  const claude = {
    inspect: vi.fn(() => Promise.resolve(profile)),
    readDefaults: vi.fn(() => Promise.resolve(defaults)),
    updateDefaults: vi.fn(() => Promise.resolve(defaults)),
    setDefaultConfig: vi.fn(() => Promise.resolve(defaults)),
    authenticate: vi.fn(() => Promise.resolve({})),
  };
  const codex = {
    ...claude,
    inspect: vi.fn(() => Promise.resolve({ ...profile, engine: "codex" as const })),
  };
  const app = await createCodexlyServer({
    ...createServerOptions(createProvider().provider),
    acpAgents: { codex, claude } satisfies AcpAgentServices,
  });
  closeCallbacks.push(() => app.close());
  const response = await app.inject({ method: "GET", url: "/v1/acp/agents/claude" });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual(profile);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(codex.inspect).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) {
    const saved = await app.inject({
      method: "PUT",
      url: "/v1/acp/agents/claude/defaults",
      payload: { values: { enabled: false } },
      headers: { "idempotency-key": "acp-settings" },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toEqual(defaults);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/acp/agents/claude/authenticate",
          payload: { methodId: "login" },
          headers: { "idempotency-key": "acp-login" },
        })
      ).statusCode,
    ).toBe(200);
  }
  expect(claude.updateDefaults).toHaveBeenCalledExactlyOnceWith({ enabled: false });
  expect(claude.authenticate).toHaveBeenCalledOnce();
  expect(claude.authenticate.mock.calls[0]).toMatchObject(["login", expect.any(AbortSignal)]);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/v1/acp/agents/claude/defaults",
        payload: { values: { enabled: true } },
        headers: { "idempotency-key": "acp-settings" },
      })
    ).statusCode,
  ).toBe(409);
  for (const payload of [{ values: { enabled: 1 } }, { values: {}, extra: "reject" }])
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/v1/acp/agents/claude/defaults",
          payload,
          headers: { "idempotency-key": "invalid" },
        })
      ).statusCode,
    ).toBe(400);
});

it("单项默认配置使用严格 PATCH 契约、保持 false 和幂等完整响应", async () => {
  const setDefaultConfig = vi.fn(() => Promise.resolve(defaults));
  const service = {
    inspect: () => Promise.resolve(profile),
    readDefaults: () => Promise.resolve(defaults),
    updateDefaults: () => Promise.resolve(defaults),
    authenticate: () => Promise.resolve({}),
    setDefaultConfig,
  };
  const app = await createCodexlyServer({
    ...createServerOptions(createProvider().provider),
    acpAgents: { codex: service, claude: service },
  });
  closeCallbacks.push(() => app.close());
  const url = "/v1/acp/agents/claude/defaults";
  for (let i = 0; i < 2; i++) {
    const response = await app.inject({
      method: "PATCH",
      url,
      payload: { configId: "enabled", value: false },
      headers: { "idempotency-key": "patch-once" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual(defaults);
    expect(response.headers["cache-control"]).toBe("no-store");
  }
  expect(setDefaultConfig).toHaveBeenCalledExactlyOnceWith("enabled", false);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url,
        payload: { configId: "enabled", value: true },
        headers: { "idempotency-key": "patch-once" },
      })
    ).statusCode,
  ).toBe(409);
  for (const payload of [
    { configId: "enabled", value: 0 },
    { configId: "enabled", value: false, extra: true },
  ])
    expect(
      (
        await app.inject({
          method: "PATCH",
          url,
          payload,
          headers: { "idempotency-key": "invalid-patch" },
        })
      ).statusCode,
    ).toBe(400);
});

it("LAN 认证先于 ACP 访问，未注入服务明确不可用", async () => {
  const service = {
    inspect: vi.fn(() => Promise.resolve(profile)),
    readDefaults: vi.fn(() => Promise.resolve(defaults)),
    updateDefaults: vi.fn(() => Promise.resolve(defaults)),
    setDefaultConfig: vi.fn(() => Promise.resolve(defaults)),
    authenticate: vi.fn(() => Promise.resolve({})),
  };
  const lan = await createCodexlyServer({
    ...createServerOptions(createProvider().provider, { access: { pairingCode: "pair" } }),
    acpAgents: { codex: service, claude: service },
  });
  closeCallbacks.push(() => lan.close());
  expect((await lan.inject({ method: "GET", url: "/v1/acp/agents/claude" })).statusCode).toBe(401);
  expect(service.inspect).not.toHaveBeenCalled();
  const app = await createCodexlyServer(createServerOptions(createProvider().provider));
  closeCallbacks.push(() => app.close());
  expect((await app.inject({ method: "GET", url: "/v1/acp/agents/codex" })).statusCode).toBe(503);
});

it("会话配置验证项目与任务身份并保持原始取值", async () => {
  const h = createProvider();
  const task = await h.startTask();
  const base = createServerOptions(h.provider);
  const readSessionConfiguration = vi.fn(() => Promise.resolve(defaults.configOptions));
  const sessionState = {
    configOptions: defaults.configOptions,
    availableCommands: [{ name: "review", description: "检查", input: { hint: "范围" } }],
  };
  const readSessionState = vi.fn(() => Promise.resolve(sessionState));
  const rewindLastTurn = vi.fn(() => Promise.resolve());
  const setSessionConfiguration = vi.fn(() => Promise.resolve(defaults.configOptions));
  const readTaskMetadata = vi.fn((id: string) =>
    Promise.resolve(id === task.id ? { ...task, projectId: "codexly" } : undefined),
  );
  const app = await createCodexlyServer({
    ...base,
    provider: {
      ...base.provider,
      forProject: (project) => ({
        ...base.provider.forProject(project),
        readTaskMetadata,
        readSessionConfiguration,
        readSessionState,
        rewindLastTurn,
        setSessionConfiguration,
      }),
    },
  });
  closeCallbacks.push(() => app.close());
  const url = `/v1/projects/codexly/tasks/${task.id}/acp/config`;
  const session = await app.inject({
    method: "GET",
    url: `/v1/projects/codexly/tasks/${task.id}/acp/session`,
  });
  expect(session.statusCode, session.body).toBe(200);
  expect(session.json()).toEqual(sessionState);
  expect(
    (await app.inject({ method: "GET", url: "/v1/projects/codexly/tasks/foreign/acp/session" }))
      .statusCode,
  ).toBe(404);
  expect(readSessionState).toHaveBeenCalledExactlyOnceWith(task.id);
  const rewind = (id: string, expectedTurnId: string) =>
    app.inject({
      method: "POST",
      url: `/v1/projects/codexly/tasks/${id}/acp/rewind`,
      payload: { expectedTurnId },
      headers: { "idempotency-key": "rewind" },
    });
  expect((await rewind("foreign", "latest")).statusCode).toBe(404);
  expect((await rewind(task.id, "")).statusCode).toBe(400);
  expect((await rewind(task.id, "latest")).statusCode).toBe(200);
  expect((await rewind(task.id, "latest")).statusCode).toBe(200);
  expect(rewindLastTurn).toHaveBeenCalledExactlyOnceWith(task.id, "latest");
  const read = await app.inject({ method: "GET", url });
  expect(read.statusCode, read.body).toBe(200);
  expect(read.json()).toEqual(defaults.configOptions);
  const saved = await app.inject({
    method: "PUT",
    url,
    payload: { configId: "enabled", value: false },
    headers: { "idempotency-key": "session-config" },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(setSessionConfiguration).toHaveBeenCalledExactlyOnceWith(task.id, "enabled", false);
  expect(
    (await app.inject({ method: "GET", url: "/v1/projects/codexly/tasks/foreign/acp/config" }))
      .statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ method: "GET", url: `/v1/projects/missing/tasks/${task.id}/acp/config` }))
      .statusCode,
  ).toBe(404);
  expect(readSessionConfiguration).toHaveBeenCalledOnce();
});

it("供应商 HTTP 配置使用通用 ACP 契约并保持幂等，不回显密钥", async () => {
  const page = {
    providers: [{ providerId: "main", supported: ["openai"], required: false, current: null }],
    restartRequired: true,
  };
  const providers = {
    list: vi.fn(() => Promise.resolve(page)),
    configure: vi.fn(() => Promise.resolve(page)),
    disable: vi.fn(() => Promise.resolve(page)),
  };
  const service = {
    providers,
    inspect: () => Promise.resolve(profile),
    readDefaults: () => Promise.resolve(defaults),
    updateDefaults: () => Promise.resolve(defaults),
    setDefaultConfig: () => Promise.resolve(defaults),
    authenticate: () => Promise.resolve({}),
  };
  const app = await createCodexlyServer({
    ...createServerOptions(createProvider().provider),
    acpAgents: { codex: service, claude: service },
  });
  closeCallbacks.push(() => app.close());
  const url = "/v1/acp/agents/claude/providers";
  expect((await app.inject({ method: "GET", url })).json()).toEqual(page);
  const config = {
    providerId: "main",
    apiType: "openai",
    baseUrl: "https://gateway.example",
    headers: { authorization: "secret" },
  };
  for (let i = 0; i < 2; i++) {
    const response = await app.inject({
      method: "PUT",
      url,
      payload: config,
      headers: { "idempotency-key": "provider-once" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).not.toContain("secret");
  }
  expect(providers.configure).toHaveBeenCalledExactlyOnceWith(config);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `${url}/main`,
        headers: { "idempotency-key": "disable-once" },
      })
    ).statusCode,
  ).toBe(200);
  expect(providers.disable).toHaveBeenCalledExactlyOnceWith("main");
});

it("认证表单凭据通过 HTTP 到达服务，响应不回显秘密", async () => {
  const authenticate = vi.fn(() => Promise.resolve({}));
  const service = {
    inspect: () => Promise.resolve(profile),
    readDefaults: () => Promise.resolve(defaults),
    updateDefaults: () => Promise.resolve(defaults),
    setDefaultConfig: () => Promise.resolve(defaults),
    authenticate,
  };
  const app = await createCodexlyServer({
    ...createServerOptions(createProvider().provider),
    acpAgents: { codex: service, claude: service },
  });
  closeCallbacks.push(() => app.close());
  const response = await app.inject({
    method: "POST",
    url: "/v1/acp/agents/codex/authenticate",
    headers: { "idempotency-key": "form-key" },
    payload: { methodId: "api-key", credentials: { apiKey: "private-form-key" } },
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(authenticate).toHaveBeenCalledWith("api-key", expect.any(AbortSignal), {
    apiKey: "private-form-key",
  });
  expect(response.body).not.toContain("private-form-key");
});
it("Agent 目录支持任意 ACP 身份、严格配置和安装幂等", async () => {
  const page = {
    agents: [
      {
        engine: "acp-gemini" as const,
        name: "Gemini",
        description: "",
        installed: false,
        enabled: false,
        detected: false,
        environmentKeys: [],
      },
    ],
  };
  const install = vi.fn(() => Promise.resolve()),
    update = vi.fn(() => Promise.resolve()),
    remove = vi.fn(() => Promise.resolve()),
    configure = vi.fn(() => Promise.resolve());
  const checkedPage = {
    agents: page.agents.map((agent) => ({
      ...agent,
      installed: true,
      canUpdate: true,
      installedVersion: "1.0.0",
      updateVersion: "1.1.0",
    })),
  };
  const list = vi.fn((_discover?: boolean, checkUpdates?: boolean) =>
    Promise.resolve(checkUpdates ? checkedPage : page),
  );
  const service = {
    inspect: () => Promise.resolve(profile),
    readDefaults: () => Promise.resolve(defaults),
    updateDefaults: () => Promise.resolve(defaults),
    setDefaultConfig: () => Promise.resolve(defaults),
    authenticate: () => Promise.resolve({}),
  };
  const app = await createCodexlyServer({
    ...createServerOptions(createProvider().provider),
    acpAgents: {
      codex: service,
      claude: service,
      catalog: {
        list,
        install,
        configure,
        update,
        remove,
        progress: () => ({
          discovery: { checked: 2, total: 10 },
          operations: [
            {
              engine: "acp-gemini",
              name: "Gemini",
              action: "update",
              progress: { stage: "downloading", received: 10, total: 20 },
            },
          ],
        }),
      },
    },
  });
  closeCallbacks.push(() => app.close());
  expect((await app.inject({ method: "GET", url: "/v1/acp/registry" })).json()).toEqual(page);
  expect(
    (await app.inject({ method: "GET", url: "/v1/acp/registry?checkUpdates=true" })).json(),
  ).toEqual(checkedPage);
  expect(list).toHaveBeenLastCalledWith(false, true);
  for (let i = 0; i < 2; i++)
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/acp/registry/install",
          payload: { engine: "acp-gemini" },
          headers: { "idempotency-key": "same-agent" },
        })
      ).statusCode,
    ).toBe(200);
  expect(install).toHaveBeenCalledExactlyOnceWith("acp-gemini");
  install
    .mockRejectedValueOnce(
      new AcpAgentInstallError("ACP_NODE_NOT_FOUND", {
        cause: new Error("private installation detail"),
      }),
    )
    .mockRejectedValueOnce(
      Object.assign(new Error("private installation detail"), { code: "ENOSPC" }),
    );
  for (const [idempotencyKey, message] of [
    ["missing-node", "ACP_NODE_NOT_FOUND"],
    ["full-disk", "ACP 宿主未能完成安装操作：磁盘空间不足（ENOSPC）"],
  ] as const) {
    const failure = await app.inject({
      method: "POST",
      url: "/v1/acp/registry/install",
      payload: { engine: "codex" },
      headers: { "idempotency-key": idempotencyKey },
    });
    expect(failure.statusCode).toBe(422);
    expect(failure.json()).toMatchObject({ code: "ACP_AGENT_INSTALL_FAILED", message });
    expect(failure.body).not.toContain("private installation detail");
  }
  const progress = await app.inject({ method: "GET", url: "/v1/acp/registry/progress" });
  expect(progress.statusCode).toBe(200);
  expect(progress.json()).toMatchObject({
    discovery: { checked: 2, total: 10 },
    operations: [{ action: "update", progress: { stage: "downloading", received: 10, total: 20 } }],
  });
  for (const [action, mutate] of [
    ["update", update],
    ["remove", remove],
  ] as const) {
    for (let i = 0; i < 2; i++)
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/v1/acp/registry/${action}`,
            payload: { engine: "acp-gemini" },
            headers: { "idempotency-key": "maintenance" },
          })
        ).statusCode,
      ).toBe(200);
    expect(mutate).toHaveBeenCalledExactlyOnceWith("acp-gemini");
  }
  for (const engine of ["acp-../evil", "acp-", "unknown"])
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/acp/registry/install",
          payload: { engine },
          headers: { "idempotency-key": engine },
        })
      ).statusCode,
    ).toBe(400);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/v1/acp/registry/configuration",
        payload: {
          engine: "acp-custom",
          name: "自定义",
          command: "/bin/agent",
          args: ["--acp"],
          enabled: true,
        },
        headers: { "idempotency-key": "custom" },
      })
    ).statusCode,
  ).toBe(200);
  expect(configure).toHaveBeenCalledExactlyOnceWith({
    engine: "acp-custom",
    name: "自定义",
    command: "/bin/agent",
    args: ["--acp"],
    enabled: true,
  });
});

it("底栏查询只读取 CodeFree O 账号额度，空值和零剩余额度可区分", async () => {
  const resetAt = "2027-01-15T08:00:00.000Z";
  const view = {
    sevenDay: null,
    fiveHour: 0,
    fiveHourResetAt: resetAt,
    tier: "L1",
    workdaySchedule: { timeZone: "Asia/Shanghai", startTime: "08:30", endTime: "17:30" },
    meters: [{ label: "monthly", remaining: 50, resetAt }],
    reason: null,
  };
  const readQuota = vi.fn(() => Promise.resolve(view));
  const service = {
    readQuota,
    inspect: () => Promise.resolve(profile),
    readDefaults: () => Promise.resolve(defaults),
    updateDefaults: () => Promise.resolve(defaults),
    setDefaultConfig: () => Promise.resolve(defaults),
    authenticate: () => Promise.resolve({}),
  };
  const app = await createCodexlyServer({
    ...createServerOptions(createProvider().provider),
    acpAgents: { codex: service, claude: service, "acp-codefree-o": service },
  });
  closeCallbacks.push(() => app.close());
  const response = await app.inject({ method: "GET", url: "/v1/acp/agents/acp-codefree-o/quota" });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual(view);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(readQuota).toHaveBeenCalledOnce();
});
