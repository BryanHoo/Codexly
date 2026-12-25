import packageManifest from "../../../package.json" with { type: "json" };
import { backpressureAcpUpdates } from "./connection-backpressure.js";
import { ACP_V1_MODE_OPTION, projectAcpConfig, projectAcpModes } from "./session-options.js";
import type { AcpBackgroundTarget, AcpConfigOption } from "@codexly/protocol";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { AcpAuthStatusTracker } from "./auth-status.js";
import { AcpQuota } from "./protocol-quota.js";
import { AcpSessionMetadataStore, type AcpSessionMetadata } from "./session-metadata.js";
import { AcpRequestElicitation, registerAcpElicitation } from "./request-elicitation.js";
import { AcpForkCursors } from "./fork-cursors.js";
import {
  cancelAcpPrompt,
  removeAcpSession,
  type ActivePrompt,
  type PendingCancellation,
} from "./connection-cancellation.js";
import { acpClientCapabilities, type AcpClientCallbacks } from "./connection-callbacks.js";
export type { AcpClientCallbacks } from "./connection-callbacks.js";
const SESSION_CAPACITY = 64;
/** 通过 ACP 稳定接口及 Agent 主动公布的扩展通信。 */
export class AcpConnection {
  nativeModel?: string;
  prepareSession?: (sessionId: string) => Promise<void>;
  routeChanged?: () => Promise<boolean>;
  async assertCurrentRoute() {
    if (await this.routeChanged?.()) throw new Error("供应商已更改，请重新发送");
  }
  readonly #activePrompts = new Map<string, ActivePrompt>();
  readonly #cancellations = new Map<string, PendingCancellation>();
  readonly #sessions = new Set<string>();
  readonly supportsSteering: boolean;
  #pendingBindings = 0;
  private constructor(
    readonly initialization: acp.InitializeResponse,
    readonly transport: acp.ClientConnection,
    readonly nativeImageFiles: boolean,
    readonly drainUpdates: () => Promise<void>,
    private readonly authStatus: AcpAuthStatusTracker,
    readonly quota: AcpQuota,
    private readonly replaying: Set<string>,
    private readonly resetSubagentWork: (rootSessionId: string) => void,
    private readonly metadata: AcpSessionMetadataStore,
    readonly requestElicitation: AcpRequestElicitation | undefined,
    readonly forkCursors: AcpForkCursors,
    private readonly publishForeground: (
      sessionId: string,
      state: "running" | "idle",
    ) => Promise<void>,
    private readonly updateConfiguration: (
      sessionId: string,
      options: AcpConfigOption[] | { approval: string | boolean },
      usesV1Modes?: boolean,
    ) => Promise<void>,
  ) {
    this.supportsSteering = AcpSessionMetadataStore.supportsSteering(initialization);
    const release = () => {
      for (const cancellation of this.#cancellations.values()) cancellation.finish();
    };
    void transport.closed.then(release, release);
  }
  static async connect(
    stream: acp.Stream,
    callbacks: AcpClientCallbacks = {},
    options: { handshakeTimeoutMs?: number } = {},
  ): Promise<AcpConnection> {
    let updates = Promise.resolve();
    const replaying = new Set<string>();
    const metadata = new AcpSessionMetadataStore();
    const authStatus = new AcpAuthStatusTracker();
    const quota = new AcpQuota();
    const forkCursors = new AcpForkCursors();
    const requestElicitation = callbacks.supportsRequestElicitation
      ? new AcpRequestElicitation()
      : undefined;
    const enqueue = (operation: () => void | Promise<void>) => {
      updates = updates.then(operation);
      void updates.catch((error: unknown) => {
        transport.close(error);
      });
      return updates;
    };
    const client = authStatus
      .register(quota.register(acp.client({ name: "codexly" })))
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        return enqueue(async () => {
          const { sessionId } = params;
          // 子会话与根会话共用同一个 load 响应边界，嵌套公告也按根会话判定新旧。
          const root = callbacks.subagentRoot?.(sessionId);
          const historical = replaying.has(root ?? sessionId);
          if (params.update.sessionUpdate === "cursor_update") {
            if (params.update._meta?.["codexly.dev/rewind"] !== "confirmed") {
              if (root === undefined && callbacks.onUpdate)
                forkCursors.update(sessionId, params.update);
              return;
            }
            // 请求回执与主动回退共用通知。按会话和游标核对，不能让其他通知确认本地删改。
            forkCursors.delete(sessionId);
            const pending = forkCursors.pendingRewinds.get(sessionId);
            if (pending) {
              pending.confirmed =
                pending.confirmed === undefined && pending.cursorId === params.update.cursorId;
            } else if (!historical) callbacks.onAgentRewind?.(root ?? sessionId);
            return;
          }
          // v1 回放的配置、命令和用量同样是 Agent 确认的会话元数据。
          const state = root === undefined ? metadata.update(params) : undefined;
          if (state) await callbacks.onSessionState?.(sessionId, state);
          await callbacks.onUpdate?.(params, historical);
        });
      });
    const transport: acp.ClientConnection = registerAcpElicitation(
      client,
      callbacks,
      requestElicitation,
      () => transport.signal,
    )
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) => {
        // 不提供隐式批准；UI 必须保留 agent 原始 optionId 和权限含义。
        return (
          callbacks.requestPermission?.(params, AbortSignal.any([signal, transport.signal])) ?? {
            outcome: { outcome: "cancelled" as const },
          }
        );
      })
      .connect({
        readable: backpressureAcpUpdates(stream.readable, () => updates),
        writable: requestElicitation?.writable(stream.writable) ?? stream.writable,
      });
    const timeout = setTimeout(() => {
      transport.close(new Error("ACP 握手超时"));
    }, options.handshakeTimeoutMs ?? 30_000);
    timeout.unref();
    try {
      const initialization = await transport.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "codexly", version: packageManifest.version },
        clientCapabilities: acpClientCapabilities(callbacks),
      });
      if (initialization.protocolVersion !== acp.PROTOCOL_VERSION)
        throw new Error(`不支持 ACP 协议版本 ${String(initialization.protocolVersion)}`);
      metadata.setAgent(initialization);
      const cleanUp = async () => {
        authStatus.close();
        try {
          for (const [id, state] of metadata.disconnected()) {
            await callbacks.onSessionState?.(id, state);
          }
        } finally {
          metadata.clear();
        }
      };
      void transport.closed.then(cleanUp, cleanUp).catch(() => undefined);
      return new AcpConnection(
        initialization,
        transport,
        initialization.agentCapabilities?._meta?.["codexly/native-image-files"] === 1,
        () => updates,
        authStatus,
        quota,
        replaying,
        (sessionId) => callbacks.resetSubagentWork?.(sessionId),
        metadata,
        requestElicitation,
        forkCursors,
        (sessionId, foreground) =>
          enqueue(async () => {
            const state = metadata.foreground(sessionId, foreground);
            if (state) await callbacks.onSessionState?.(sessionId, state);
          }),
        (id, options, usesV1Modes) =>
          enqueue(async () => {
            const state = Array.isArray(options)
              ? metadata.configure(id, options, usesV1Modes)
              : metadata.setApproval(id, options.approval);
            if (state) await callbacks.onSessionState?.(id, state);
          }),
      );
    } catch (error) {
      transport.close(error);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  get closed(): Promise<void> {
    return this.transport.closed;
  }
  get atSessionCapacity(): boolean {
    return this.#sessions.size + this.#pendingBindings >= SESSION_CAPACITY;
  }
  get canCloseSessions(): boolean {
    return !!this.initialization.agentCapabilities?.sessionCapabilities?.close;
  }
  get canRestoreSessions(): boolean {
    return (
      this.canReplaySessions || !!this.initialization.agentCapabilities?.sessionCapabilities?.resume
    );
  }
  get canReplaySessions(): boolean {
    return this.initialization.agentCapabilities?.loadSession === true;
  }

  assertSessionReady(sessionId: string): void {
    if (this.isAwaitingCancellation(sessionId))
      throw new Error("ACP 会话的取消尚未确认，请稍后重试");
  }

  isAwaitingCancellation(sessionId: string): boolean {
    return this.#cancellations.get(sessionId)?.timedOut === true;
  }

  recycleAbandoned(): boolean {
    if (
      this.#pendingBindings ||
      ![...this.#cancellations.values()].some(({ timedOut }) => timedOut) ||
      [...this.#activePrompts.keys()].some((id) => !this.#cancellations.get(id)?.timedOut) ||
      (!this.canRestoreSessions && !this.#allSessionsAbandoned())
    )
      return false;
    this.close();
    return true;
  }

  #allSessionsAbandoned(): boolean {
    return [...this.#sessions].every((id) => this.#cancellations.get(id)?.timedOut);
  }
  readAuthStatus() {
    if (this.initialization.agentCapabilities?.auth?.status)
      return this.authStatus.readStandard(this.transport);
    const marker = this.initialization.agentCapabilities?._meta?.["authStatus"];
    return this.authStatus.read(marker !== undefined && marker !== null);
  }
  readSessionState(sessionId: string): AcpSessionMetadata {
    const state = this.metadata.read(sessionId);
    return this.supportsSteering ? { ...state, canSteer: true } : state;
  }
  readPreviewCommands(sessionId: string) {
    return this.metadata.waitForCommands(sessionId, this.transport.signal);
  }
  canAutoApprove(sessionId: string): boolean {
    return !this.isAwaitingCancellation(sessionId) && this.metadata.canAutoApprove(sessionId);
  }
  readSessionUsage(sessionId: string | undefined) {
    return sessionId ? this.metadata.readUsage(sessionId) : null;
  }
  cacheSessionConfiguration(sessionId: string, options: AcpConfigOption[]): Promise<void> {
    // 默认值初始化只能提交已经由 ACP 响应确认的完整选项，不建立另一份配置缓存。
    return this.updateConfiguration(sessionId, options);
  }
  forgetSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
    this.forkCursors.pendingReplays.delete(sessionId);
    this.metadata.delete(sessionId);
    this.forkCursors.delete(sessionId);
  }
  get canForkSessions(): boolean {
    return !!this.initialization.agentCapabilities?.sessionCapabilities?.fork;
  }
  async forkSession(request: acp.ForkSessionRequest): Promise<string> {
    if (!this.canForkSessions) throw new Error("ACP Agent 未声明会话分支能力");
    await this.prepareSession?.(request.sessionId);
    const { sessionId } = await this.#bindNewSession(
      () => this.transport.agent.request(acp.methods.agent.session.fork, request),
      request.sessionId,
    );
    return sessionId;
  }
  newSession(request: acp.NewSessionRequest) {
    return this.#bindNewSession(() =>
      this.transport.agent.request(acp.methods.agent.session.new, request),
    );
  }

  /** ACP 新建和分支都直接建立暖绑定，使用同一容量与配置边界。 */
  async #bindNewSession(open: () => Promise<acp.NewSessionResponse>, source?: string) {
    this.#beginBinding();
    try {
      const result = await open();
      if (
        source !== undefined &&
        (!result.sessionId || result.sessionId === source || this.#sessions.has(result.sessionId))
      )
        throw new Error("ACP Agent 返回了无效的分支会话");
      const configOptions = await this.#publishSessionOptions(result.sessionId, result);
      this.#sessions.add(result.sessionId);
      await this.drainUpdates();
      return { ...result, configOptions };
    } finally {
      this.#finishBinding();
    }
  }
  async resumeSession(
    request: acp.ResumeSessionRequest,
    replay = false,
    signal?: AbortSignal,
  ): Promise<
    Omit<acp.ResumeSessionResponse, "configOptions"> & { configOptions: AcpConfigOption[] }
  > {
    const { sessionId } = request;
    if (replay && !this.canReplaySessions) throw new Error("ACP Agent 未声明历史重放能力");
    if (!this.canRestoreSessions) throw new Error("ACP Agent 未声明会话能力");
    this.assertSessionReady(sessionId);
    if (this.#activePrompts.has(sessionId)) throw new Error("会话正在进行中");
    // 必须保持原生会话身份；错误直接返回，禁止回退 newSession 丢失上下文。
    this.#beginBinding(sessionId);
    this.resetSubagentWork(sessionId);
    const load = replay || !this.initialization.agentCapabilities?.sessionCapabilities?.resume;
    if (load) {
      // 完整回放重建 Agent 宣告的游标集合，避免继续使用已撤销的历史位置。
      this.forkCursors.delete(sessionId);
      this.replaying.add(sessionId);
    }
    try {
      await this.prepareSession?.(sessionId);
      // v1 的 load 响应即回放边界；resume 仅在明确声明且无需正文时使用。
      const params = { ...request, mcpServers: request.mcpServers ?? [] };
      const options = signal
        ? { cancellationSignal: signal, stopWaitingOnCancel: true }
        : undefined;
      const result = load
        ? await this.transport.agent.request(acp.methods.agent.session.load, params, options)
        : await this.transport.agent.request(acp.methods.agent.session.resume, params, options);
      this.replaying.delete(sessionId);
      await this.drainUpdates();
      const configOptions = await this.#publishSessionOptions(sessionId, result);
      this.#sessions.add(sessionId);
      return { ...result, configOptions };
    } catch (error) {
      // 恢复失败时，丢弃请求期间收集的实时子会话工作状态。
      this.resetSubagentWork(sessionId);
      if (load) this.forkCursors.delete(sessionId);
      throw error;
    } finally {
      this.replaying.delete(sessionId);
      this.#finishBinding();
    }
  }
  async #publishSessionOptions(sessionId: string, result: acp.LoadSessionResponse) {
    // Agent 同时返回新旧字段时，以 configOptions 为完整、权威的配置集合。
    const modes = result.configOptions == null ? result.modes : undefined;
    const options = modes ? projectAcpModes(modes) : projectAcpConfig(result.configOptions ?? []);
    await this.updateConfiguration(sessionId, options, Boolean(modes));
    return this.readSessionState(sessionId).configOptions;
  }
  #beginBinding(sessionId?: string): void {
    // 绑定中的并发请求也占用额度，退订但无法 close 的会话仍计入真实连接容量。
    if ((sessionId === undefined || !this.#sessions.has(sessionId)) && this.atSessionCapacity)
      throw new Error("ACP 活跃会话达到容量限制");
    this.#pendingBindings++;
  }
  #finishBinding(): void {
    // 并发会话绑定全部结束后才清理未绑定缓存，不能删除另一请求提前公布的命令。
    if (--this.#pendingBindings === 0) this.metadata.retain(this.#sessions);
  }

  async prompt(request: acp.PromptRequest): Promise<{ stopReason: string }> {
    const id = request.sessionId;
    this.assertSessionReady(id);
    if (!this.#sessions.has(id)) throw new Error("ACP 会话尚未加载");
    if (this.#activePrompts.has(id)) throw new Error("会话已有输入进行中");
    const active: ActivePrompt = {
      abandoned: Promise.withResolvers<{ stopReason: "cancelled" }>(),
      foregroundActive: true,
    };
    this.#activePrompts.set(id, active);
    // v1 响应代表整个回合结束，不存在 v2 的消息接受回执与前台终态等待。
    // 请求进入传输后不自动重发；返回前等待已接收的增量完成投影。
    const response = (async () => {
      try {
        const result = await this.transport.agent.request(
          acp.methods.agent.session.prompt,
          request,
        );
        await this.drainUpdates();
        return { stopReason: result.stopReason };
      } finally {
        try {
          if (!this.transport.signal.aborted) await this.publishForeground(id, "idle");
        } finally {
          this.#activePrompts.delete(id);
          const cancellation = this.#cancellations.get(id);
          if (cancellation?.sent) cancellation.finish();
        }
      }
    })();
    void this.publishForeground(id, "running").catch((error: unknown) => {
      this.close(error);
    });
    return Promise.race([response, active.abandoned.promise]);
  }

  canElicitInSession(sessionId: string): boolean {
    return this.#activePrompts.has(sessionId) && !this.#cancellations.has(sessionId);
  }

  canSteerSession(sessionId: string): boolean {
    return (
      this.supportsSteering &&
      this.#activePrompts.get(sessionId)?.foregroundActive === true &&
      !this.#cancellations.has(sessionId)
    );
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
    signal?: AbortSignal,
  ): Promise<
    Omit<acp.SetSessionConfigOptionResponse, "configOptions"> & { configOptions: AcpConfigOption[] }
  > {
    this.assertSessionReady(sessionId);
    signal?.throwIfAborted();
    const requestOptions = signal
      ? { cancellationSignal: signal, stopWaitingOnCancel: true }
      : undefined;
    if (!this.#sessions.has(sessionId)) throw new Error("ACP 会话尚未加载");
    if (configId === AcpSessionMetadataStore.antigravityApprovalOption) {
      await this.updateConfiguration(sessionId, { approval: value });
      return { configOptions: this.readSessionState(sessionId).configOptions };
    }
    if (
      configId === ACP_V1_MODE_OPTION &&
      typeof value === "string" &&
      this.metadata.v1ModeOptions(sessionId, value)
    ) {
      const result = await this.transport.agent.request(
        acp.methods.agent.session.setMode,
        { sessionId, modeId: value },
        requestOptions,
      );
      const options = this.metadata.v1ModeOptions(sessionId, value);
      if (options) await this.updateConfiguration(sessionId, options);
      await this.drainUpdates();
      return { ...result, configOptions: this.readSessionState(sessionId).configOptions };
    }
    const request: acp.SetSessionConfigOptionRequest =
      typeof value === "boolean"
        ? { sessionId, configId, type: "boolean", value }
        : { sessionId, configId, value };
    const result = await this.transport.agent.request(
      acp.methods.agent.session.setConfigOption,
      request,
      requestOptions,
    );
    const configOptions = projectAcpConfig(result.configOptions);
    await this.updateConfiguration(sessionId, configOptions, false);
    await this.drainUpdates();
    return { configOptions: this.readSessionState(sessionId).configOptions };
  }

  async closeSession(sessionId: string): Promise<void> {
    this.assertSessionReady(sessionId);
    if (!this.canCloseSessions) {
      // 未实现 close 的 v1 Agent 继续计入连接容量，直到整个连接回收。
      return;
    }
    await removeAcpSession(this.transport, sessionId, "close");
    await this.drainUpdates();
    this.forgetSession(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.assertSessionReady(sessionId);
    if (!this.initialization.agentCapabilities?.sessionCapabilities?.delete)
      throw new Error("ACP agent 不支持原生会话删除");
    await removeAcpSession(this.transport, sessionId, "delete");
    this.forgetSession(sessionId);
  }

  hasBackgroundWork(sessionId?: string): boolean {
    return this.metadata.hasBackgroundWork(sessionId);
  }

  cancelBackground(sessionId: string, target: AcpBackgroundTarget): Promise<void> {
    this.assertSessionReady(sessionId);
    // v1 没有 Agent 侧 terminal/cancel 或 tool_call/cancel 标准方法。
    void target;
    return Promise.reject(new Error("ACP v1 不支持单项后台工作取消"));
  }

  cancel(sessionId: string): Promise<void> {
    return cancelAcpPrompt(
      sessionId,
      this.#cancellations,
      this.#activePrompts,
      this.transport,
      () => {
        if (this.#allSessionsAbandoned()) this.recycleAbandoned();
      },
    );
  }

  close(error?: unknown): void {
    this.authStatus.close();
    this.transport.close(error);
    this.#sessions.clear();
    this.metadata.clear();
  }
}
