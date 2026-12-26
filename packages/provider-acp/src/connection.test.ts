import { projectAcpConfig } from "./session-options.js";
import { testPrompt } from "./acp-v1-peer.test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { acpClientCapabilities } from "./connection-callbacks.js";
import { AcpConnection } from "./connection.js";
import { acpGoalControls, requestAcpGoal } from "./goal.js";
import type { AgentProviderEventListener } from "@codexly/core";
import { previewAcpConfig } from "./config-preview.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function fixture(
  capabilities: acp.AgentCapabilities = {
    loadSession: true,
    sessionCapabilities: { close: {}, list: {} },
  },
) {
  const outbound = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const inbound = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const initialize = vi.fn<
    (
      context: acp.AgentRequestContext<acp.InitializeRequest>,
    ) => acp.InitializeResponse | Promise<acp.InitializeResponse>
  >((_context) => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: "test-agent", version: "1" },
    agentCapabilities: capabilities,
  }));
  const create = vi.fn<
    (
      context: acp.AgentRequestContext<acp.NewSessionRequest>,
    ) => acp.NewSessionResponse | Promise<acp.NewSessionResponse>
  >(() => ({ sessionId: "native-session", configOptions: [] }));
  const load = vi.fn<
    (
      context: acp.AgentRequestContext<acp.ResumeSessionRequest>,
    ) => acp.ResumeSessionResponse | Promise<acp.ResumeSessionResponse>
  >(async ({ params, client }: acp.AgentRequestContext<acp.ResumeSessionRequest>) => {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "test-message",
        content: { type: "text", text: "旧问题" },
      },
    });
    return { configOptions: [] };
  });
  const cancel = vi.fn();
  const app = acp
    .agent({ name: "test-agent" })
    .onRequest(acp.methods.agent.initialize, initialize)
    .onRequest(acp.methods.agent.session.new, create)
    .onRequest(acp.methods.agent.session.load, load)
    .onNotification(acp.methods.agent.session.cancel, cancel);
  const start = () => {
    const agent = app.connect({ readable: outbound.readable, writable: inbound.writable });
    cleanup.push(() => {
      agent.close();
    });
  };
  const stream = { writable: outbound.writable, readable: inbound.readable };
  return { app, stream, initialize, create, load, cancel, start };
}

async function connect(
  f: ReturnType<typeof fixture>,
  callbacks: Parameters<typeof AcpConnection.connect>[1] = {},
) {
  f.start();
  const connection = await AcpConnection.connect(f.stream, callbacks);
  cleanup.push(() => {
    connection.close();
  });
  return connection;
}

it("标准认证按能力查询，推送覆盖完整快照且不从账号列表推断登录", async () => {
  const f = fixture({ auth: { status: {} } });
  f.app.onRequest(acp.methods.agent.auth.status, () => ({
    state: "authenticated",
    accounts: [{ active: true, label: "Plus", email: "me@example.com", _meta: { secret: "x" } }],
  }));
  f.create.mockImplementationOnce(async ({ client }) => {
    await client.notify(acp.methods.client.auth.statusUpdate, {
      state: "unauthenticated",
      accounts: [{ active: true, label: "Old" }],
    });
    await client.notify("_auth/status_update", { authStatus: { kind: "account", label: "Old" } });
    return { sessionId: "new" };
  });
  const connection = await connect(f);
  expect(await connection.readAuthStatus()).toEqual({
    kind: "account",
    label: "Plus",
    account: { email: "me@example.com" },
  });
  await connection.newSession({ cwd: "/tmp", mcpServers: [] });
  expect(await connection.readAuthStatus()).toMatchObject({ kind: "none" });
});

it("Claude 标准身份只读取认证类型和套餐，不带出私有元数据", async () => {
  const f = fixture({ auth: { status: {} } });
  f.app.onRequest(acp.methods.agent.auth.status, () => ({
    state: "authenticated",
    accounts: [{ label: "Key", _meta: { claudeCode: { kind: "api_key", token: "secret" } } }],
  }));
  f.create.mockImplementationOnce(async ({ client }) => {
    await client.notify(acp.methods.client.auth.statusUpdate, {
      state: "authenticated",
      accounts: [{ label: "Claude", _meta: { claudeCode: { kind: "account", plan: "max" } } }],
    });
    return { sessionId: "new" };
  });
  const connection = await connect(f);
  expect(await connection.readAuthStatus()).toEqual({ kind: "api_key", label: "Key" });
  await connection.newSession({ cwd: "/tmp", mcpServers: [] });
  expect(await connection.readAuthStatus()).toEqual({
    kind: "account",
    label: "Claude",
    account: { plan: "max" },
  });
});

it("标准认证的未知状态等待后续通知，不根据账号列表放行", async () => {
  const f = fixture({ auth: { status: {} } });
  f.app.onRequest(acp.methods.agent.auth.status, ({ client }) => {
    setTimeout(() => {
      void client.notify(acp.methods.client.auth.statusUpdate, { state: "unauthenticated" });
    }, 10);
    return { state: "unknown", accounts: [{ active: true, label: "Old" }] };
  });
  expect(await (await connect(f)).readAuthStatus()).toMatchObject({ kind: "none" });
});

it("认证查询中的新通知优先于过期响应，免登录不伪装成账号", async () => {
  const f = fixture({ auth: { status: {} } });
  f.app.onRequest(acp.methods.agent.auth.status, async ({ client }) => {
    await client.notify(acp.methods.client.auth.statusUpdate, { state: "not_required" });
    return { state: "unknown" };
  });
  expect(await (await connect(f)).readAuthStatus()).toMatchObject({ kind: "external" });
});

it("协商 Codex 目标能力并只采用当前会话确认的暂停、恢复和清除状态", async () => {
  const f = fixture();
  const snapshot = (status: string) => ({
    objective: "修复命令发送",
    status,
    createdAt: 1_763_000_000_000,
    updatedAt: 1_763_000_001_000,
    tokenBudget: 100,
    tokensUsed: 12,
    timeUsedSeconds: 3,
  });
  const meta = (goal: unknown) => ({ jetbrains: { air: { goal } } });
  f.initialize.mockReturnValue({
    protocolVersion: acp.PROTOCOL_VERSION,
    _meta: meta({
      version: 1,
      controlMethod: "_session/goal",
      actions: ["pause", "resume", "clear"],
    }),
  });
  f.create.mockImplementation(async ({ client }) => {
    await client.notify(acp.methods.client.session.update, {
      sessionId: "native-session",
      update: { sessionUpdate: "session_info_update", _meta: meta(snapshot("active")) },
    });
    return { sessionId: "native-session", configOptions: [] };
  });
  const controls = vi.fn<(params: { sessionId: string; action: string }) => void>();
  const resumeReply = Promise.withResolvers<undefined>();
  f.app.onRequest(
    "_session/goal",
    (value) => value as { sessionId: string; action: string },
    async ({ client, params }) => {
      controls(params);
      const goal =
        params.action === "clear"
          ? null
          : snapshot(params.action === "pause" ? "paused" : "active");
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "session_info_update", _meta: meta(goal) },
      });
      if (params.action === "resume") await resumeReply.promise;
      return {};
    },
  );
  let listener: AgentProviderEventListener | undefined;
  const connection = await connect(f, {
    supportsGoals: true,
    onSessionState: (sessionId, state) => {
      if (sessionId === "native-session")
        listener?.({ type: "acp.session.updated", taskId: "task", payload: { state } });
    },
  });
  expect(f.initialize.mock.calls[0]?.[0].params.clientCapabilities?._meta).toEqual({
    jetbrains: { air: { version: 1, capabilities: ["sessionRewind"] } },
  });
  await connection.newSession({ cwd: "/work", mcpServers: [] });
  expect(connection.readSessionState("native-session")).toMatchObject({
    goal: { status: "active", createdAt: new Date(snapshot("active").createdAt).toISOString() },
    goalActions: ["pause", "resume", "clear"],
  });
  await expect(requestAcpGoal(connection, "other-session", "pause")).rejects.toThrow(
    "未声明此会话",
  );
  await expect(requestAcpGoal(connection, "native-session", "pause")).resolves.toMatchObject({
    status: "paused",
  });
  const goalControls = acpGoalControls(
    () => Promise.resolve({ agent: connection, sessionId: "native-session" }),
    () => Promise.resolve(connection.readSessionState("native-session")),
    (onEvent) => {
      listener = onEvent;
      return () => {
        listener = undefined;
      };
    },
  );
  // 恢复 RPC 仍在等待自主回合，右栏收到 ACP 的确认状态后可以继续操作。
  await expect(goalControls.updateGoal("task", { status: "active" })).resolves.toMatchObject({
    status: "active",
  });
  await expect(goalControls.clearGoal("task")).resolves.toBeUndefined();
  expect(connection.readSessionState("native-session").goal).toBeNull();
  resumeReply.resolve(undefined);
  expect(controls.mock.calls.map(([params]) => params)).toEqual(
    ["pause", "resume", "clear"].map((action) => ({ sessionId: "native-session", action })),
  );
});

it("仅声明已实现的客户端能力，启用标准布尔配置但不声明终端认证", async () => {
  const f = fixture();
  await connect(f);
  expect(f.initialize.mock.calls[0]?.[0].params.protocolVersion).toBe(1);
  expect(acpClientCapabilities({}).session).not.toHaveProperty("rewind");
  expect(
    f.initialize.mock.calls[0]?.[0].params.clientCapabilities?.auth?.terminal,
  ).not.toBeTruthy();
});

it("处理主动回退的连接同时协商游标和回退能力", () => {
  // 新版 SDK 作为接收端会过滤旧草案字段，检查发送端实际构造的握手参数。
  expect(
    acpClientCapabilities({ onUpdate: vi.fn(), onAgentRewind: vi.fn() }).session,
  ).toMatchObject({
    cursors: {},
    rewind: {},
  });
});

describe("共享 ACP 连接", () => {
  it.each([false, true])(
    "草稿预览在关闭会话前接收异步命令列表（有命令 %s）",
    async (hasCommands) => {
      const commands: acp.AvailableCommand[] = hasCommands
        ? [{ name: "review", description: "检查" }]
        : [];
      const f = fixture();
      f.create.mockImplementation(({ client }) => {
        setTimeout(() => {
          void client.notify(acp.methods.client.session.update, {
            sessionId: "preview",
            update: { sessionUpdate: "available_commands_update", availableCommands: commands },
          });
        }, 30);
        return { sessionId: "preview", configOptions: [] };
      });
      const close = vi.fn(() => ({}));
      f.app.onRequest(acp.methods.agent.session.close, close);
      const connection = await connect(f);
      const result = await previewAcpConfig(
        connection,
        "/project",
        { configured: true, values: {} } as never,
        {},
        undefined,
        { includeCommands: true },
      );
      expect(result).toMatchObject({
        availableCommands: commands.map(({ name, description }) => ({ name, description })),
      });
      expect(close).toHaveBeenCalledOnce();
    },
  );
  it("并发创建保留早于响应到达的命令，完整配置响应不丢命令或另一个待绑定会话", async () => {
    const f = fixture({ loadSession: true, sessionCapabilities: { close: {} } });
    const secondEntered = Promise.withResolvers<undefined>(),
      release = Promise.withResolvers<undefined>();
    f.create.mockImplementation(async ({ params, client }) => {
      const sessionId = params.cwd === "/a" ? "a" : "b";
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { type: "command", name: `command-${sessionId}`, description: "Command" },
          ],
        },
      });
      if (sessionId === "a") await secondEntered.promise;
      else {
        secondEntered.resolve(undefined);
        await release.promise;
      }
      return {
        sessionId,
        configOptions: [],
        availableCommands: [
          { type: "command", name: "command-" + sessionId, description: "Command" },
        ],
      };
    });
    f.app.onRequest(acp.methods.agent.session.close, () => ({}));
    const config: acp.SessionConfigOption[] = [
      { id: "fast", name: "加速", type: "boolean", currentValue: true },
    ];
    f.app.onRequest(acp.methods.agent.session.setConfigOption, () => ({ configOptions: config }));
    const onSessionState = vi.fn();
    const connection = await connect(f, { onSessionState });
    const a = connection.newSession({ cwd: "/a", mcpServers: [] }),
      b = connection.newSession({ cwd: "/b", mcpServers: [] });
    try {
      expect((await a).sessionId).toBe("a");
      expect(connection.readSessionState("b").availableCommands[0]?.name).toBe("command-b");
    } finally {
      release.resolve(undefined);
    }
    await b;
    expect(connection.readSessionState("a").availableCommands[0]?.name).toBe("command-a");
    expect(connection.readSessionState("b").availableCommands[0]?.name).toBe("command-b");
    await connection.setConfigOption("a", "fast", true);
    expect(connection.readSessionState("a")).toEqual({
      configOptions: projectAcpConfig(config),
      availableCommands: [{ name: "command-a", description: "Command" }],
    });
    expect(onSessionState).toHaveBeenCalled();
    await connection.closeSession("a");
    expect(connection.readSessionState("a")).toEqual({ configOptions: [], availableCommands: [] });
    connection.close();
    expect(connection.readSessionState("b")).toEqual({ configOptions: [], availableCommands: [] });
  });

  it("历史重放中的命令及配置进入同一状态，加载失败清理未绑定元数据", async () => {
    const f = fixture();
    f.load.mockImplementation(async ({ params, client }) => {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ type: "command", name: "review", description: "检查" }],
        },
      });
      if (params.sessionId === "missing") throw new acp.RequestError(-32002, "不存在");
      return {
        availableCommands: [{ type: "command", name: "review", description: "Review" }],
        configOptions: [
          { id: "mode", name: "模式", type: "boolean" as const, currentValue: false },
        ],
      };
    });
    const connection = await connect(f);
    await connection.resumeSession({ sessionId: "old", cwd: "/a", mcpServers: [] });
    expect(connection.readSessionState("old")).toMatchObject({
      configOptions: [{ currentValue: false }],
      availableCommands: [{ name: "review" }],
    });
    await expect(
      connection.resumeSession({ sessionId: "missing", cwd: "/a", mcpServers: [] }),
    ).rejects.toThrow("不存在");
    expect(connection.readSessionState("missing").availableCommands).toEqual([]);
    expect(connection.readSessionState("old").availableCommands).toHaveLength(1);
  });

  it("使用稳定版本握手且不声明未实现的文件或终端能力", async () => {
    const f = fixture();
    const connection = await connect(f);
    expect(connection.initialization.protocolVersion).toBe(1);
    expect(f.initialize.mock.calls[0]?.[0].params.clientCapabilities).toMatchObject({
      session: { configOptions: { boolean: {} } },
    });
    expect((await connection.newSession({ cwd: "/workspace", mcpServers: [] })).sessionId).toBe(
      "native-session",
    );
  });

  it("用原生会话身份加载旧历史，失败不创建替代会话", async () => {
    const f = fixture();
    const updates: acp.SessionNotification[] = [];
    const connection = await connect(f, {
      onUpdate: (update) => {
        updates.push(update);
      },
    });
    await connection.resumeSession({
      sessionId: "old-native-id",
      cwd: "/workspace",
      mcpServers: [],
    });
    expect(updates[0]?.sessionId).toBe("old-native-id");
    expect(updates[0]?.update.sessionUpdate).toBe("user_message_chunk");
    expect(f.create).not.toHaveBeenCalled();
    f.load.mockRejectedValueOnce(new acp.RequestError(-32002, "历史不存在"));
    await expect(
      connection.resumeSession({ sessionId: "missing", cwd: "/workspace", mcpServers: [] }),
    ).rejects.toThrow("历史不存在");
    expect(f.create).not.toHaveBeenCalled();
  });

  it("未协商历史加载时显式拒绝", async () => {
    const f = fixture({});
    const connection = await connect(f);
    await expect(
      connection.resumeSession({ sessionId: "old", cwd: "/workspace", mcpServers: [] }),
    ).rejects.toThrow("会话能力");
    expect(f.load).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it("按序转发增量和权限选项，不自动批准", async () => {
    const f = fixture();
    const updates: string[] = [];
    const permission = vi.fn((request: acp.RequestPermissionRequest) => {
      const option = request.options[1];
      if (!option) throw new Error("测试缺少拒绝选项");
      return Promise.resolve({
        outcome: { outcome: "selected" as const, optionId: option.optionId },
      });
    });
    f.app.onRequest(
      acp.methods.agent.session.prompt,
      testPrompt(async ({ params, client }) => {
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "test-message",
            content: { type: "text", text: "第一段" },
          },
        });
        const result = await client.request(acp.methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: { toolCallId: "tool", title: "修改文件" },
          options: [
            { kind: "allow_once", optionId: "allow", name: "允许" },
            { kind: "reject_once", optionId: "reject", name: "拒绝" },
          ],
        });
        expect(result.outcome).toEqual({ outcome: "selected", optionId: "reject" });
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "test-message",
            content: { type: "text", text: "第二段" },
          },
        });
        return { stopReason: "end_turn" };
      }),
    );
    const connection = await connect(f, {
      requestPermission: permission,
      onUpdate: ({ update }) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
          updates.push(update.content.text);
      },
    });
    await connection.newSession({ cwd: "/workspace", mcpServers: [] });
    expect(
      await connection.prompt({
        sessionId: "native-session",
        prompt: [{ type: "text", text: "你好" }],
      }),
    ).toEqual({ stopReason: "end_turn" });
    expect(updates).toEqual(["第一段", "第二段"]);
    expect(permission).toHaveBeenCalledOnce();
  });

  it("缺少权限处理器时取消请求", async () => {
    const f = fixture();
    f.app.onRequest(
      acp.methods.agent.session.prompt,
      testPrompt(async ({ params, client }) => {
        expect(
          await client.request(acp.methods.client.session.requestPermission, {
            sessionId: params.sessionId,
            toolCall: { toolCallId: "t" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          }),
        ).toEqual({ outcome: { outcome: "cancelled" } });
        return { stopReason: "end_turn" };
      }),
    );
    const connection = await connect(f);
    await connection.newSession({ cwd: "/workspace", mcpServers: [] });
    await connection.prompt({
      sessionId: "native-session",
      prompt: [{ type: "text", text: "input" }],
    });
  });

  it("同会话拒绝重叠 prompt，cancel 使用通知且保留最终结果", async () => {
    const f = fixture();
    let finish!: (value: { stopReason: "cancelled" }) => void;
    const started = Promise.withResolvers<undefined>();
    f.app.onRequest(
      acp.methods.agent.session.prompt,
      testPrompt(() => {
        started.resolve(undefined);
        return new Promise<{ stopReason: "cancelled" }>((resolve) => {
          finish = resolve;
        });
      }),
    );
    f.cancel.mockImplementation(() => {
      finish({ stopReason: "cancelled" });
    });
    const connection = await connect(f);
    await connection.newSession({ cwd: "/workspace", mcpServers: [] });
    const result = connection.prompt({
      sessionId: "native-session",
      prompt: [{ type: "text", text: "input" }],
    });
    await started.promise;
    await expect(
      connection.prompt({ sessionId: "native-session", prompt: [{ type: "text", text: "input" }] }),
    ).rejects.toThrow("进行中");
    await connection.cancel("native-session");
    expect(await result).toEqual({ stopReason: "cancelled" });
  });

  it("连接关闭使未完成请求失败且可重复关闭", async () => {
    const f = fixture();
    const started = Promise.withResolvers<undefined>();
    f.app.onRequest(
      acp.methods.agent.session.prompt,
      testPrompt(
        ({ signal }) =>
          new Promise((_resolve, reject) => {
            started.resolve(undefined);
            signal.addEventListener(
              "abort",
              () => {
                reject(new Error("关闭"));
              },
              { once: true },
            );
          }),
      ),
    );
    const connection = await connect(f);
    await connection.newSession({ cwd: "/workspace", mcpServers: [] });
    const result = connection.prompt({
      sessionId: "native-session",
      prompt: [{ type: "text", text: "input" }],
    });
    const rejected = expect(result).rejects.toThrow();
    await started.promise;
    connection.close();
    connection.close();
    await rejected;
    await connection.closed;
  });
  it("拒绝不支持的协议版本并关闭连接", async () => {
    const f = fixture();
    f.initialize.mockReturnValueOnce({
      protocolVersion: 2,
      agentInfo: { name: "test-agent", version: "1" },
      agentCapabilities: {},
    });
    f.start();
    await expect(AcpConnection.connect(f.stream)).rejects.toThrow(/protocol version|协议版本/);
  });

  it("握手超时会关闭连接，避免遗留永不完成的等待", async () => {
    const f = fixture();
    f.initialize.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("已关闭"));
            },
            { once: true },
          );
        }),
    );
    f.start();
    await expect(AcpConnection.connect(f.stream, {}, { handshakeTimeoutMs: 20 })).rejects.toThrow(
      "握手超时",
    );
  });

  it("设置选项保留 agent 返回的完整配置，支持布尔值", async () => {
    const f = fixture();
    const config: acp.SessionConfigOption[] = [
      { id: "fast", name: "加速", type: "boolean", currentValue: true },
    ];
    const set = vi.fn(({ params }: acp.AgentRequestContext<acp.SetSessionConfigOptionRequest>) => {
      expect(params).toMatchObject({
        sessionId: "native-session",
        configId: "fast",
        type: "boolean",
        value: true,
      });
      return { configOptions: config };
    });
    f.app.onRequest(acp.methods.agent.session.setConfigOption, set);
    const connection = await connect(f);
    await connection.newSession({ cwd: "/workspace", mcpServers: [] });
    expect(await connection.setConfigOption("native-session", "fast", true)).toEqual({
      configOptions: projectAcpConfig(config),
    });
  });
  it("历史加载返回前等待异步投影完成，并按通知顺序交付", async () => {
    const f = fixture();
    const gate = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const order: string[] = [];
    const connection = await connect(f, {
      onUpdate: async () => {
        entered.resolve(undefined);
        await gate.promise;
        order.push("历史落盘");
      },
    });
    const loading = connection
      .resumeSession({ sessionId: "old", cwd: "/workspace", mcpServers: [] })
      .then(() => {
        order.push("加载完成");
      });
    await entered.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    gate.resolve(undefined);
    await loading;
    expect(order).toEqual(["历史落盘", "加载完成"]);
  });
  it("仅在 agent 声明能力时关闭单个会话，并移除本地可发送状态", async () => {
    const f = fixture({ loadSession: true, sessionCapabilities: { close: {} } });
    const close = vi.fn(() => ({}));
    f.app.onRequest(acp.methods.agent.session.close, close);
    const connection = await connect(f);
    await connection.newSession({ cwd: "/workspace", mcpServers: [] });
    await connection.closeSession("native-session");
    expect(close).toHaveBeenCalledOnce();
    await expect(
      connection.prompt({ sessionId: "native-session", prompt: [{ type: "text", text: "input" }] }),
    ).rejects.toThrow("尚未加载");
    const unsupported = await connect(fixture({}));
    await expect(unsupported.closeSession("old")).resolves.toBeUndefined();
  });
});

it("握手期间自动接收原生认证状态，仅保留公开身份字段", async () => {
  const f = fixture({ _meta: { authStatus: {} } });
  f.initialize.mockImplementation(({ client }) => {
    setTimeout(() => {
      void client.notify("_auth/status_update", {
        authStatus: {
          kind: "account",
          label: "ChatGPT Pro",
          account: { email: "user@example.com", token: "must-not-leak" },
          vendor: { secret: "must-not-leak" },
        },
      });
    }, 10);
    return {
      protocolVersion: 1,
      agentInfo: { name: "test-agent", version: "1" },
      agentCapabilities: { _meta: { authStatus: {} } },
    };
  });
  const connection = await connect(f);
  expect(await connection.readAuthStatus()).toEqual({
    kind: "account",
    label: "ChatGPT Pro",
    account: { email: "user@example.com" },
  });
  expect(f.create).not.toHaveBeenCalled();
});

it("未声明认证状态能力时保持未知，不创建会话推测登录", async () => {
  const f = fixture();
  const connection = await connect(f);
  expect(await connection.readAuthStatus()).toBeUndefined();
  expect(f.create).not.toHaveBeenCalled();
});

it.each([
  ["completed", { state: "idle", stopReason: "end_turn" }],
  ["failed", { state: "idle", stopReason: "error" }],
  ["cancelled", { state: "idle", stopReason: "cancelled" }],
  ["disconnected", { state: "unknown" }],
])("AIR 子会话创建和 %s 通知通过 SDK 校验并保留历史归属", async (state, expected) => {
  const f = fixture();
  f.load.mockImplementationOnce(async ({ params: { sessionId }, client }) => {
    for (const update of [
      { sessionUpdate: "subagent_spawned", name: "审查", task: "检查改动", capabilities: {} },
      { sessionUpdate: "subagent_state_update", state },
    ]) {
      await client.notify("session/update", {
        sessionId,
        update: { ...update, subagentSessionId: "child" },
      });
    }
    return {};
  });
  const updates: acp.SessionUpdate[] = [];
  const connection = await connect(f, {
    supportsGoals: true,
    supportsSubagents: true,
    onUpdate({ sessionId, update }, historical) {
      if (sessionId === "old" && historical) updates.push(update);
    },
  });
  await connection.resumeSession({ sessionId: "old", cwd: "/a", mcpServers: [] });
  expect(updates).toMatchObject([
    {
      sessionUpdate: "subagent_update",
      sessionId: "child",
      title: "审查",
      description: "检查改动",
      state: { state: "running" },
    },
    {
      sessionUpdate: "subagent_update",
      sessionId: "child",
      state: expected,
    },
  ]);
});
