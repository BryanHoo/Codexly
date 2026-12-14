import { prepareClaudeProvider } from "./claude-provider-settings.js";
import { saveCodexProvider } from "./codex-provider-settings.js";
import { hasAcpAgentConnection } from "@codexly/protocol";
import { methods, RequestError } from "@agentclientprotocol/sdk/unstable";
import { AcpAuthenticationRequiredError, PendingRequestResolutionError } from "@codexly/core";
import type {
  AcpAgentProfile,
  AcpAuthCredentials,
  AcpAuthElicitationRequest,
  AcpAuthElicitationResponse,
  AcpAuthStatus,
  AgentEngine,
} from "@codexly/protocol";
import type { AcpAgentLaunchOptions } from "./agent-launcher.js";
import type { AcpConnection } from "./connection.js";
import { waitForAcpPreview } from "./config-preview.js";
import { parseCodefreeAuthorization } from "./codefree-authorization.js";
import type { NativeConnection } from "./native-connection.js";
import type { AcpSettingsStore, AcpStoredSettings } from "./settings-store.js";
import type { AcpElicitations } from "./elicitation.js";

// 自定义地址可能还缺少凭据。用有效连接配置或适配器公布的身份确认后再启用。
export function readyForAutoEnable(profile?: AcpAgentProfile): boolean {
  if (!profile?.connection || profile.providerRestoreFailed) return hasAcpAgentConnection(profile);
  return (
    profile.connection.hasCredentials ||
    profile.authStatus?.kind === "api_key" ||
    profile.authStatus?.kind === "gateway"
  );
}

export async function prepareNativeLogin(
  engine: AgentEngine,
  methodId: string,
  store: AcpSettingsStore,
  readNative: () => Promise<NativeConnection | undefined>,
) {
  if (engine === "codex") return () => saveCodexProvider(store);
  if (engine === "claude" && !methodId.startsWith("gateway") && (await readNative()))
    return prepareClaudeProvider(store);
}

export async function logoutAcpConnection(
  profile: AcpAgentProfile,
  connection: AcpConnection | undefined,
  store: AcpSettingsStore,
): Promise<void> {
  if (profile.engine === "codex") await saveCodexProvider(store);
  if (profile.engine === "claude" && profile.connection?.source === "native") {
    const reset = await prepareClaudeProvider(store);
    await reset();
  }
  if (
    profile.authStatus &&
    profile.authStatus.kind !== "none" &&
    connection?.initialization.agentCapabilities?.auth?.logout
  )
    await connection.transport.agent.request(
      methods.agent.logout,
      {},
      {
        cancellationSignal: AbortSignal.timeout(15_000),
        stopWaitingOnCancel: true,
      },
    );
  if (profile.connection?.source === "application") {
    // 清除应用持久化的地址和密钥，重建连接时也不会重新应用旧覆盖。
    await store.update(profile.engine, (current) => ({ ...current, providers: {} }));
  }
}

export function resolveAcpAuthElicitation(
  engine: AgentEngine,
  input: AcpAuthElicitationRequest,
  elicitations: AcpElicitations | undefined,
): AcpAuthElicitationResponse {
  if ("requestId" in input) {
    const request = elicitations
      ?.list(engine)
      .find(({ requestId }) => requestId === input.requestId);
    if (!request || !elicitations)
      throw new PendingRequestResolutionError("not_found", "ACP 认证问卷已结束");
    elicitations.resolve({
      projectId: request.projectId,
      taskId: request.taskId,
      turnId: request.turnId,
      itemId: request.itemId,
      type: request.type,
      requestId: request.requestId,
      resolution: input.resolution,
    });
  }
  return elicitations?.listWithExternalStatus(engine) ?? [];
}

export async function connectForAcpInspection(
  connect: (signal?: AbortSignal, options?: AcpAgentLaunchOptions) => Promise<AcpConnection>,
  codefree: boolean,
  credential: string | undefined,
  signal?: AbortSignal,
): Promise<AcpConnection | undefined> {
  if (!codefree) return connect(signal, signal ? { signal } : undefined);
  // 干净安装先显示登录按钮，避免仅查看设置就启动厂商授权窗口。
  if (!credential) return;
  const pendingLogin = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, pendingLogin.signal]) : pendingLogin.signal;
  try {
    return await connect(lifetime, {
      signal: lifetime,
      onStderrLine: (line) => {
        if (parseCodefreeAuthorization(line)) pendingLogin.abort();
      },
    });
  } catch (error) {
    if (pendingLogin.signal.aborted || error instanceof AcpAuthenticationRequiredError) return;
    throw error;
  }
}

export async function inspectAcpAuth(
  engine: AgentEngine,
  connection: AcpConnection,
  codefree: boolean,
  antigravity: () => Promise<AcpAuthStatus>,
  openCodeConnected?: () => Promise<boolean>,
): Promise<AcpAuthStatus | undefined> {
  const status = await connection.readAuthStatus();
  if (status || connection.initialization.agentCapabilities?.auth?.status) return status;
  if (openCodeConnected)
    return { kind: (await openCodeConnected()) ? "external" : "none", label: "OpenCode" };
  if (codefree) return { kind: "account", label: "CodeFree O" };
  if (engine === "acp-antigravity-acp") return antigravity();
}

// 只信任宿主选定的适配器，不根据对端自报的 agentInfo 或同名方法授予私有扩展。
function supportsApiKeyAuth(engine: AgentEngine): boolean {
  return engine === "codex" || engine === "claude";
}

export async function authenticateAcpConnection(
  engine: AgentEngine,
  connection: AcpConnection,
  methodId: string,
  credentials?: AcpAuthCredentials,
  signal?: AbortSignal,
) {
  if (credentials && (methodId !== "api-key" || !supportsApiKeyAuth(engine)))
    throw new Error("该认证方式不支持 API Key");
  const method = connection.initialization.authMethods?.find((value) => value.id === methodId);
  if (!method) throw new Error("ACP 认证方式未公布");
  if ("type" in method) throw new Error("当前宿主未启用 ACP 终端认证");
  const options = signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined;
  if (!credentials)
    return connection.transport.agent.request(methods.agent.authenticate, { methodId }, options);
  // 私有扩展可能在错误里回显密钥，不能保留原始错误或 cause。
  try {
    return await connection.transport.agent.request(
      methods.agent.authenticate,
      { methodId, _meta: { "api-key": { apiKey: credentials.apiKey } } },
      options,
    );
  } catch {
    signal?.throwIfAborted();
    throw new Error("API Key 认证失败");
  }
}

/** 仅转发握手公布的能力和展示字段。 */
export function projectAcpAgentProfile(
  engine: AcpAgentProfile["engine"],
  initialization: AcpConnection["initialization"],
  authStatus: AcpAgentProfile["authStatus"],
  connection: AcpAgentProfile["connection"],
  authMethods?: AcpAgentProfile["authMethods"],
): AcpAgentProfile {
  return {
    engine,
    protocolVersion: initialization.protocolVersion,
    ...(authStatus ? { authStatus } : {}),
    ...(connection ? { connection } : {}),
    ...(initialization.agentCapabilities?.providers ? { providerConfiguration: true } : {}),
    agentInfo: {
      name: initialization.agentInfo?.name ?? engine,
      version: initialization.agentInfo?.version ?? "unknown",
      ...(initialization.agentInfo?.title ? { title: initialization.agentInfo.title } : {}),
    },
    authMethods:
      authMethods ??
      (initialization.authMethods ?? [])
        .filter((method) => method.id !== "api-key" || supportsApiKeyAuth(engine))
        .map((method) => ({
          id: method.id,
          name: method.name,
          ...(method.description ? { description: method.description } : {}),
          ...("type" in method ? { type: "terminal" as const } : {}),
        })),
  };
}

/** 优先报告生效的应用覆盖，只展示凭据是否存在。 */
export async function projectAcpConnectionSettings(
  saved: AcpStoredSettings,
  readNative: () => Promise<NativeConnection | undefined>,
  authStatus?: AcpAuthStatus,
): Promise<AcpAgentProfile["connection"]> {
  const active = Object.values(saved.providers ?? {}).find(
    (provider) => !saved.disabledProviders?.includes(provider.providerId),
  );
  const source = active ?? (await readNative());
  if (!source) return undefined;
  // 保留 CLI 地址供表单回填。原生供应商明确需要账号时，已退出的账号不能只凭地址算作连接。
  if ("requiresAccount" in source && authStatus?.kind === "none") return undefined;
  return {
    source: active ? "application" : "native",
    ...(source.baseUrl ? { baseUrl: source.baseUrl } : {}),
    apiType: source.apiType,
    hasCredentials: Object.keys(source.headers ?? {}).some((name) =>
      ["authorization", "x-api-key", "api-key"].includes(name.toLowerCase()),
    ),
    ...(active ? { providerId: active.providerId } : {}),
  };
}

/** Antigravity 的握手和历史列表在未登录时也成功，创建会话才会校验现有凭据。 */
export async function probeAntigravityAuth(
  connection: AcpConnection,
  cwd: string,
  releaseSession: (sessionId: string) => Promise<void>,
  closeConnection: () => Promise<void>,
): Promise<AcpAuthStatus> {
  const label = "Google Antigravity";
  const deadline = AbortSignal.timeout(15_000);
  try {
    const session = await waitForAcpPreview(
      connection.newSession({ cwd, mcpServers: [] }),
      deadline,
    ).catch((error: unknown) => {
      if (error instanceof RequestError && error.code === -32000) return undefined;
      throw error;
    });
    if (!session) return { kind: "none", label };
    // 设置服务先登记后台会话再释放，防止探测会话进入用户历史。
    await waitForAcpPreview(releaseSession(session.sessionId), deadline);
    // 订阅档位由厂商明确提供时才标记账号，其余成功会话只确认外部凭据可用。
    const metadata = session._meta?.["antigravity"];
    const hasTier =
      typeof metadata === "object" && metadata !== null && "tier" in metadata && !!metadata.tier;
    return { kind: hasTier ? "account" : "external", label };
  } catch (error) {
    await closeConnection().catch(() => undefined);
    throw error;
  }
}

export async function authenticateWithElicitation(
  engine: AgentEngine,
  connection: AcpConnection,
  methodId: string,
  signal: AbortSignal | undefined,
  credentials: AcpAuthCredentials | undefined,
  attemptId: string | undefined,
  elicitations: AcpElicitations | undefined,
) {
  const info = connection.initialization.agentInfo;
  const agent = [info?.title, info?.name].find((label) => label?.trim()) ?? engine;
  const authenticate = () =>
    authenticateAcpConnection(engine, connection, methodId, credentials, signal);
  if (connection.requestElicitation && elicitations && attemptId !== undefined) {
    await connection.requestElicitation.run(
      methods.agent.authenticate,
      {
        request: (input, lifetime) =>
          elicitations.request(
            engine,
            attemptId,
            agent,
            input,
            signal ? AbortSignal.any([signal, lifetime]) : lifetime,
          ),
        complete: (id) => {
          elicitations.complete(id);
        },
      },
      authenticate,
    );
  } else await authenticate();
}
