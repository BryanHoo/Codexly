import { quotaView, type CodefreeQuotaSnapshot } from "./codefree-quota.js";
import { realpath } from "node:fs/promises";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { AcpConnection, type AcpClientCallbacks } from "./connection.js";
import type { AcpAgentLaunchOptions } from "./agent-launcher.js";
import { AcpProcess, type AcpProcessCommand } from "./process.js";
import { AcpStartupError } from "@codexly/core";
import { diagnoseCodexStartup } from "./native-connection.js";
import { startCodefreeServer, type CodefreeServer } from "./codefree-server.js";
import { projectAcpConfig } from "./session-options.js";
import { CodefreeBackends } from "./codefree-backends.js";
import { readCodefreeConfiguration, type CodefreeOption } from "./codefree-configuration.js";
import { nativeAcpModelRefresh } from "./model-refresh.js";
import { CodefreeOutput, runCodefreeTurn, type NativeMessage } from "./codefree-turn.js";
import type { CodefreeTurnState } from "./codefree-turn-status.js";

import {
  attachMcp,
  commandList,
  directoryPatch,
  listSessions,
  readOwnedSession,
  type NativeSession,
} from "./codefree-session.js";
import { CODEFREE_LOGIN } from "./codefree-authorization.js";
import {
  codefreeApprovalId,
  codefreeApprovalMetadata,
  codefreeApprovalOption,
  codefreeApprovalPolicy,
} from "./codefree-permissions.js";
type Client = acp.AgentRequestContext<acp.PromptRequest>["client"];
const pathFor = (id: string) => "/session/" + encodeURIComponent(id);
/** 两端使用同一 SDK 内存传输，项目级连接复用 serve，任务仍用厂商原生 sessionId 持久化。 */
export async function startCodefreeAdapter(
  spec: AcpProcessCommand,
  callbacks: AcpClientCallbacks = {},
  options: AcpAgentLaunchOptions = {},
) {
  const initial = await startCodefreeServer(spec, options);
  const shared = new CodefreeBackends(initial, (signal) =>
    startCodefreeServer(spec, {
      signal,
      ...(options.onDiagnostic && { onDiagnostic: options.onDiagnostic }),
    }),
  );
  const outgoing = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const incoming = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  interface Session {
    cwd: string;
    server: CodefreeServer;
    configOptions: CodefreeOption[];
    approvalChange: AbortController;
    models: Awaited<ReturnType<typeof readCodefreeConfiguration>>["models"];
    commands: ReturnType<typeof commandList>;
  }
  const sessions = new Map<string, Session>();
  const privateServers = new Set<CodefreeServer>();
  const warming = new WeakMap<CodefreeServer, Map<string, Promise<void>>>();
  // 命令目录包含企业 MCP 和技能，首次读取可能较慢。同一工作目录复用在途查询，私有会话保持隔离。
  const catalogs = new WeakMap<
    CodefreeServer,
    Map<string, { commands: ReturnType<typeof commandList>; expires: number }>
  >();
  const commandsFor = (backend: CodefreeServer, cwd: string) => {
    if (privateServers.has(backend)) return commandList(backend, cwd);
    const catalog =
      catalogs.get(backend) ??
      new Map<string, { commands: ReturnType<typeof commandList>; expires: number }>();
    catalogs.set(backend, catalog);
    const cached = catalog.get(cwd);
    if (cached && cached.expires > Date.now()) return cached.commands;
    const entry = { commands: commandList(backend, cwd), expires: Infinity };
    catalog.set(cwd, entry);
    void entry.commands.then(
      () => {
        entry.expires = Date.now() + 60000;
      },
      () => {
        catalog.delete(cwd);
      },
    );
    return entry.commands;
  };
  const turns = new Map<string, CodefreeTurnState>();
  const session = (id: string) => {
    const state = sessions.get(id);
    if (!state) throw new Error("CodeFree O 会话尚未打开");
    return state;
  };
  const release = async (id: string) => {
    const current = sessions.get(id);
    sessions.delete(id);
    if (!current) return;
    if (privateServers.delete(current.server)) await current.server.close();
    else await shared.release(current.server);
  };
  const bind = async (
    params: acp.NewSessionRequest | acp.ResumeSessionRequest | acp.ForkSessionRequest,
    client: Client,
    kind: "new" | "resume" | "fork",
  ) => {
    const { additionalDirectories, mcpServers } = params;
    const grants = directoryPatch(params.cwd, additionalDirectories);
    const base = shared.retain();
    let backend = base;
    let bound = false;
    try {
      const source =
        "sessionId" in params
          ? await readOwnedSession(base, params.cwd, params.sessionId)
          : undefined;
      const cwd = source?.directory ?? (await realpath(params.cwd));
      if (mcpServers?.length) {
        backend = await startCodefreeServer(
          { ...spec, cwd },
          {
            signal: shared.signal,
            ...(options.onDiagnostic && { onDiagnostic: options.onDiagnostic }),
          },
        );
        privateServers.add(backend);
        shared.signal.throwIfAborted();
        await attachMcp(backend, cwd, mcpServers);
      } else {
        // 模型刷新可能替换共享进程。工具预热缓存应跟随实际进程与目录。
        const projects = warming.get(backend) ?? new Map<string, Promise<void>>();
        warming.set(backend, projects);
        if (!projects.has(cwd))
          projects.set(
            cwd,
            backend
              .json("/mcp", cwd)
              .then(() => undefined)
              .catch(() => {
                projects.delete(cwd);
              }),
          );
      }
      const { models, configOptions } = await readCodefreeConfiguration(backend, cwd);
      const record = !source
        ? await backend.json<NativeSession>("/session", cwd, grants)
        : kind === "fork"
          ? await backend.json<NativeSession>(pathFor(source.id) + "/fork", cwd, {})
          : source;
      if (kind !== "new") {
        const patch = directoryPatch(cwd, additionalDirectories, record);
        if (Object.keys(patch).length)
          await (
            await backend.request(pathFor(record.id), cwd, patch, undefined, "PATCH")
          ).body?.cancel();
      }
      configOptions.push(codefreeApprovalOption(record));
      for (const option of configOptions) {
        const value =
          option.id === "model" && record.model
            ? record.model.providerID + "/" + record.model.id
            : option.id === "mode"
              ? record.agent
              : undefined;
        if (option.options.some((choice) => choice.value === value) && value)
          option.currentValue = value;
      }
      await release(record.id);
      const commands = commandsFor(backend, cwd);
      const current: Session = {
        cwd,
        configOptions,
        approvalChange: new AbortController(),
        models,
        server: backend,
        commands,
      };
      variantOptions(current, record.model?.variant);
      sessions.set(record.id, current);
      bound = true;
      void commands
        .then((availableCommands) => {
          if (sessions.get(record.id) === current)
            return client.notify(acp.methods.client.session.update, {
              sessionId: record.id,
              update: { sessionUpdate: "available_commands_update", availableCommands },
            });
        })
        .catch(() => undefined);

      return { sessionId: record.id, configOptions: current.configOptions };
    } finally {
      if (!bound && privateServers.delete(backend)) await backend.close();
      if (!bound || backend !== base) await shared.release(base);
    }
  };
  // 模型切换后重新公布该模型真实支持的推理档位。
  function variantOptions(state: Session, selected?: string) {
    const model = state.configOptions.find((o) => o.id === "model")?.currentValue;
    const variants = state.models.find((m) => m.value === model)?.variants ?? [];
    state.configOptions = state.configOptions.filter((o) => o.id !== "thought_level");
    if (variants.length)
      state.configOptions.push({
        id: "thought_level",
        category: "thought_level",
        type: "select",
        name: "推理强度",
        currentValue: selected && variants.includes(selected) ? selected : "",
        options: [
          { name: "默认", value: "" },
          ...variants.map((value) => ({ name: value, value })),
        ],
      });
  }
  const setOption = async (params: acp.SetSessionConfigOptionRequest) => {
    const state = session(params.sessionId);
    const { configOptions } = state;
    const option = configOptions.find((o) => o.id === params.configId);
    if (
      !option ||
      typeof params.value !== "string" ||
      !option.options.some((o) => o.value === params.value)
    ) {
      // 模型下架后，旧的选项值可能仍在客户端缓存。返回参数错误，保留会话当前配置。
      const message =
        params.configId === "model" ? "CodeFree O 模型不可用" : "CodeFree O 配置选项无效";
      throw acp.RequestError.invalidParams(undefined, message);
    }
    if (option.currentValue === params.value) return { configOptions };
    const value = params.value;
    if (option.id === codefreeApprovalId) {
      // 保存前读取最新元数据，保留已存的附加目录与厂商字段。
      const path = pathFor(params.sessionId);
      const record = await state.server.json<NativeSession>(path, state.cwd);
      const response = await state.server.request(
        path,
        state.cwd,
        { metadata: codefreeApprovalMetadata(record, value) },
        undefined,
        "PATCH",
      );
      const saved = (await response.json()) as NativeSession;
      if (codefreeApprovalOption(saved).currentValue !== value)
        throw new Error("CodeFree O 未保存会话审批策略");
      const previous = state.approvalChange;
      state.approvalChange = new AbortController();
      option.currentValue = value;
      // 持久化确认后再唤醒本会话的待审批请求，使当前回合按新值继续执行。
      previous.abort();
      return { configOptions };
    }
    const model =
      option.id === "model"
        ? value
        : (configOptions.find((o) => o.id === "model")?.currentValue ?? "");
    const split = model.indexOf("/");
    // 同步到原生会话，关闭连接后再次载入也能恢复用户选择。
    const body =
      option.id !== "mode"
        ? {
            model: {
              providerID: model.slice(0, split),
              id: model.slice(split + 1),
              ...(option.id === "thought_level" && value ? { variant: value } : {}),
            },
          }
        : { agent: value };
    const saved = await session(params.sessionId).server.request(
      "/api" + pathFor(params.sessionId) + (option.id !== "mode" ? "/model" : "/agent"),
      session(params.sessionId).cwd,
      body,
    );
    await saved.body?.cancel();
    option.currentValue = value;
    if (option.id === "model") variantOptions(session(params.sessionId));
    return { configOptions: session(params.sessionId).configOptions };
  };
  let compaction = false;
  let formElicitation = false;
  let notices = false;
  const methods = acp.methods.agent.session;
  const agent = acp
    .agent({ name: "codexly-codefree-o" })
    .onRequest(acp.methods.agent.initialize, ({ params }) => {
      formElicitation = !!params.clientCapabilities?.elicitation?.form;
      notices = !!params.clientCapabilities?.session?.notices;
      compaction = !!params.clientCapabilities?.session?.compaction;
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentInfo: { name: "CodeFree O", version: initial.version },
        authMethods: [{ id: CODEFREE_LOGIN, name: "CodeFree O" }],
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: {
            additionalDirectories: {},
            delete: {},
            close: {},
            resume: {},
            fork: {},
            list: {},
          },
        },
      };
    })
    .onRequest(acp.methods.agent.authenticate, ({ params }) => {
      if (params.methodId !== CODEFREE_LOGIN) throw new Error("未知的 CodeFree O 登录方式");
      // 连接创建前已由 serve 确认当前企业账号，设置页可独立发起浏览器登录。
      return {};
    })
    .onRequest(methods.new, ({ params, client }) => bind(params, client, "new"))
    .onRequest(methods.resume, ({ params, client }) => bind(params, client, "resume"))
    .onRequest(methods.load, async ({ params, client }) => {
      const { sessionId } = params;
      const opened = await bind(params, client, "resume");
      const { cwd } = session(sessionId);
      const history = await session(sessionId).server.json<NativeMessage[]>(
        pathFor(sessionId) + "/message",
        cwd,
      );
      const output = new CodefreeOutput(
        (update) => client.notify(acp.methods.client.session.update, { sessionId, update }),
        cwd,
      );
      for (const message of history)
        for (const part of message.parts) await output.part(part, message.info.role === "user");
      return opened;
    })
    .onRequest(methods.list, ({ params }) => shared.use((server) => listSessions(server, params)))
    .onRequest(methods.fork, ({ params, client }) => {
      if (params.cursorId) throw new Error("CodeFree O 仅支持完整会话分支");
      return bind(params, client, "fork");
    })
    .onRequest(methods.close, async ({ params }) => {
      await release(params.sessionId);
      return {};
    })
    .onRequest(methods.delete, async ({ params }) => {
      const state = sessions.get(params.sessionId);
      if (turns.has(params.sessionId)) throw new Error("请先取消运行中的会话");
      const remove = async (server: CodefreeServer) => {
        const response = await server.request(
          pathFor(params.sessionId),
          state?.cwd ?? spec.cwd,
          undefined,
          undefined,
          "DELETE",
        );
        await response.body?.cancel();
      };
      if (state) await remove(state.server);
      else await shared.use(remove);
      await release(params.sessionId);
      return {};
    })
    .onRequest(methods.setConfigOption, ({ params }) => setOption(params))
    .onRequest(methods.setMode, async ({ params }) => {
      await setOption({ sessionId: params.sessionId, configId: "mode", value: params.modeId });
      return {};
    })
    .onRequest(methods.prompt, async ({ params, client }) => {
      if (turns.has(params.sessionId)) throw new Error("CodeFree O 会话正在执行");
      const state = session(params.sessionId);
      const { cwd } = state;
      const value = (id: string) =>
        state.configOptions.find((o) => o.id === id)?.currentValue ?? "";
      const turn = { admitted: false, cancel: new AbortController() };
      turns.set(params.sessionId, turn);
      try {
        return await runCodefreeTurn(
          session(params.sessionId).server,
          cwd,
          client,
          params,
          value("model"),
          value("mode"),
          turn,
          session(params.sessionId).commands,
          session(params.sessionId).models.find((m) => m.value === value("model"))?.limit,
          value("thought_level"),
          compaction,
          formElicitation,
          notices,
          () => ({
            policy: codefreeApprovalPolicy(value(codefreeApprovalId)),
            changed: state.approvalChange.signal,
          }),
        );
      } finally {
        turns.delete(params.sessionId);
      }
    })
    .onNotification(methods.cancel, ({ params }) => {
      turns.get(params.sessionId)?.cancel.abort();
    })
    .connect({ readable: outgoing.readable, writable: incoming.writable });
  shared.onExit = () => {
    agent.close();
  };
  const close = () => {
    agent.close();
    return Promise.all([shared.close(), ...Array.from(privateServers, (s) => s.close())]).then(
      () => undefined,
    );
  };
  try {
    options.signal?.throwIfAborted();
    const connection = await AcpConnection.connect(
      { readable: incoming.readable, writable: outgoing.writable },
      callbacks,
      { ...options, nativeImageFiles: true },
    );
    nativeAcpModelRefresh.set(connection, async (id, model) => {
      const state = session(id);
      // 正在处理回合以及带独立 MCP 配置的会话继续使用自己的进程。
      if (turns.has(id) || privateServers.has(state.server)) return;
      const previous = state.server;
      const read = (server: CodefreeServer) =>
        readCodefreeConfiguration(server, state.cwd, AbortSignal.timeout(8_000));
      let confirmed: Awaited<ReturnType<typeof read>> | undefined;
      const backend = await shared.refresh(previous, async (candidate) => {
        confirmed = await read(candidate);
        return confirmed.models.some(({ value }) => value === model);
      });
      if (!backend) return;
      shared.retain(backend);
      let switched = false;
      try {
        const updated = confirmed ?? (await read(backend));
        const next = updated.configOptions.find((option) => option.id === "model");
        if (!next?.options.some((option) => option.value === model)) return;
        if (sessions.get(id) !== state || state.server !== previous || turns.has(id)) return;
        // 原生会话保存在同一数据库。只迁移这个空闲会话，提交仍使用原 sessionId。
        const selected = state.configOptions.find((option) => option.id === "model")?.currentValue;
        // 先保留会话实际选值，使后续 setConfigOption 即使等于新目录默认值也会写入原生记录。
        next.currentValue = selected ?? "";
        state.server = backend;
        state.models = updated.models;
        state.configOptions = [
          next,
          ...state.configOptions.filter((option) => option.id !== "model"),
        ];
        state.commands = commandsFor(backend, state.cwd);
        variantOptions(state);
        switched = true;
        const published = projectAcpConfig(state.configOptions);
        await connection.cacheSessionConfiguration(id, published);
        return published;
      } finally {
        await shared.release(switched ? previous : backend);
      }
    });
    void connection.closed.then(close, close).catch(() => undefined);
    return {
      connection,
      close,
      readCodefreeQuota: (signal?: AbortSignal) =>
        shared.use(async (server) =>
          quotaView(
            await server.json<CodefreeQuotaSnapshot>(
              "/api/aebackend/quota/v1/me",
              spec.cwd,
              undefined,
              signal,
            ),
          ),
        ),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** CodeFree O 始终由项目实现 ACP；只有其他引擎使用通用 stdio 启动器。 */
export function launchCatalogAgent(
  engine: string,
  spec: AcpProcessCommand,
  callbacks: AcpClientCallbacks = {},
  options: AcpAgentLaunchOptions = {},
) {
  if (engine === "acp-codefree-o") return startCodefreeAdapter(spec, callbacks, options);
  return AcpProcess.start(spec, callbacks, options).catch(async (error: unknown) => {
    if (options.signal?.aborted) throw error;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") throw new AcpStartupError("ACP_COMMAND_NOT_FOUND", error);
    if (code === "EACCES" || code === "EPERM")
      throw new AcpStartupError("ACP_COMMAND_DENIED", error);
    if (engine === "codex")
      throw await diagnoseCodexStartup(error, spec.cwd, { ...process.env, ...spec.env });
    throw error;
  });
}
