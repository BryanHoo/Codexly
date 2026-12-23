import type { AcpBackgroundTarget } from "@codexly/protocol";
import { AcpSubagentSessions } from "./subagent-sessions.js";
import type { AcpClientCallbacks, AcpConnection } from "./connection.js";
import { nativeAcpModelRefresh } from "./model-refresh.js";
import { submitAcpTurn } from "./turn-submission.js";
import { RequestError } from "@agentclientprotocol/sdk";
import type { LocalTask } from "@codexly/core";
import type { AcpHistory } from "./history.js";
import { AcpReplay } from "./replay.js";

const IDLE_CONNECTION_MS = 30_000;

/** 连接归属、暖退订和回收共享一个生命周期，旧连接的通知不能进入新连接。 */
export class AcpProviderConnection {
  readonly subagents = new AcpSubagentSessions();
  readonly sessions = new Map<string, string>();
  readonly detached = new Set<string>();
  readonly #disposable = new Set<string>();
  #pending: Promise<AcpConnection> | undefined;
  #instance: AcpConnection | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #previews = 0;
  #warmedByPreview = false;
  #nextModelRefresh = 0;
  #reading: string | undefined;

  constructor(
    private readonly connect: (callbacks: AcpClientCallbacks) => Promise<AcpConnection>,
    private readonly callbacks: AcpClientCallbacks,
    private readonly isIdle: (currentOperations?: number) => boolean,
    private readonly onClear: () => void,
    private readonly checkEnabled?: () => Promise<void>,
  ) {}

  get instance(): AcpConnection | undefined {
    return this.#instance;
  }

  async needsReplay(task: LocalTask, history: AcpHistory): Promise<boolean> {
    const session = this.sessions.get(task.id);
    // 已绑定的失败回合保留现场，只有原生分支的临时快照需要在暖连接上主动回放。
    return session
      ? this.#instance?.forkCursors.pendingReplays.has(session) === true
      : history.needsReplay(task.id, task.provider === "codex" ? task.updatedAt : undefined);
  }

  contextUsage(taskId: string) {
    return this.#instance?.readSessionUsage(this.sessions.get(taskId)) ?? null;
  }

  /** 会话尚未绑定时没有原生配置，草稿可继续使用已有快照。 */
  sessionState(taskId: string) {
    const session = this.sessions.get(taskId);
    return session ? this.#instance?.readSessionState(session) : undefined;
  }

  async preview<T>(run: (connection: AcpConnection) => Promise<T>): Promise<T> {
    this.#previews++;
    this.#warmedByPreview = true;
    this.#clearTimer();
    try {
      const connection = await this.get();
      if (!connection.canCloseSessions) throw new Error("ACP Agent 无法释放预览会话");
      return await run(connection);
    } finally {
      this.#previews--;
      this.recycleIdle();
    }
  }

  forgetTask(taskId: string): void {
    const session = this.sessions.get(taskId);
    if (session) this.subagents.forget(session);
    this.sessions.delete(taskId);
    this.detached.delete(taskId);
    this.#disposable.delete(taskId);
  }

  async cancelBackground(taskId: string, target: AcpBackgroundTarget): Promise<void> {
    const session = this.sessions.get(taskId);
    if (!this.#instance || !session) throw new Error("ACP 会话已断开");
    await this.#instance.cancelBackground(session, target);
  }

  async releaseSession(taskId: string, ephemeral: boolean): Promise<boolean> {
    const session = this.sessions.get(taskId);
    const agent = this.#instance;
    if (session && agent) {
      // 正在隔离的会话只能退订视图；持久会话无恢复能力时也保留原绑定。
      // v1 未声明 close 时保留暖绑定，避免把未释放的会话重新加载并重复占用容量。
      if (
        agent.isAwaitingCancellation(session) ||
        agent.hasBackgroundWork(session) ||
        this.subagents.hasWork(session) ||
        !agent.canCloseSessions ||
        (!ephemeral && !agent.canRestoreSessions)
      ) {
        this.detached.add(taskId);
        if (ephemeral) this.#disposable.add(taskId);
        return false;
      }
      await agent.closeSession(session);
    }
    if (session) this.subagents.forget(session);
    this.sessions.delete(taskId);
    return true;
  }

  /** 冷搜索独占短连接。只读回放复用历史写入事务，但不取得原生写入权或创建会话绑定。 */
  async readStored(
    task: LocalTask,
    history: AcpHistory,
    replays: Map<string, AcpReplay>,
    signal: AbortSignal,
  ) {
    const { sessionId } = task;
    if (!sessionId) return false;
    const connection = await this.get();
    signal.throwIfAborted();
    const capability = connection.initialization._meta?.["sessionRead"];
    if (
      !capability ||
      typeof capability !== "object" ||
      !("supported" in capability) ||
      capability.supported !== true
    )
      return false;
    await connection.prepareSession?.(sessionId);
    const replay = new AcpReplay(history, task.id);
    replays.set(sessionId, replay);
    this.#reading = sessionId;
    try {
      await connection.transport.agent.request(
        "_session/read",
        { sessionId, cwd: task.cwd },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      await connection.drainUpdates();
      signal.throwIfAborted();
      await replay.complete();
      return true;
    } catch (error) {
      await replay.abort(error).catch(() => undefined);
      signal.throwIfAborted();
      if (error instanceof RequestError && error.code === -32601) return false;
      throw error;
    } finally {
      replays.delete(sessionId);
      this.#reading = undefined;
    }
  }

  async get(): Promise<AcpConnection> {
    // 新进程由启动器检查开关。复用项目连接时也要拦截来自旧页面的任务、辅助生成和模型请求。
    if (this.#pending && this.checkEnabled) await this.checkEnabled();
    if (this.#closed) return Promise.reject(new Error("ACP Provider 已关闭"));
    if (!this.#pending) {
      const current = (): boolean => this.#pending === pending;
      // 先登记连接身份，再允许连接器回调；握手与路由恢复也受同一身份约束。
      const pending: Promise<AcpConnection> = Promise.resolve().then(() =>
        this.connect({
          supportsGoals: this.callbacks.supportsGoals === true,
          ...(this.callbacks.onAgentRewind && {
            onAgentRewind: (sessionId: string) => {
              if (current()) this.callbacks.onAgentRewind?.(sessionId);
            },
          }),
          supportsSubagents: this.callbacks.supportsSubagents === true,
          subagentRoot: (sessionId) =>
            current() ? this.subagents.get(sessionId)?.rootSessionId : undefined,
          resetSubagentWork: (root) => {
            if (current()) this.subagents.resetWork(root);
          },
          onSessionState: (...args) => {
            if (current()) return this.callbacks.onSessionState?.(...args);
          },
          onUpdate: (params, historical) => {
            if (!current()) return;
            const reading =
              this.#reading !== undefined &&
              (params.sessionId === this.#reading ||
                this.subagents.get(params.sessionId)?.rootSessionId === this.#reading);
            return this.callbacks.onUpdate?.(params, historical || reading);
          },
          ...(this.callbacks.requestElicitation
            ? ({
                requestElicitation: (request, signal) =>
                  (current() ? this.callbacks.requestElicitation?.(request, signal) : undefined) ??
                  Promise.resolve({ action: "cancel" }),
                onElicitationComplete: (id) => {
                  if (current()) this.callbacks.onElicitationComplete?.(id);
                },
              } satisfies Pick<AcpClientCallbacks, "requestElicitation" | "onElicitationComplete">)
            : {}),
          requestPermission: (request, signal) =>
            (current() ? this.callbacks.requestPermission?.(request, signal) : undefined) ??
            Promise.resolve({ outcome: { outcome: "cancelled" } }),
        }),
      );
      this.#pending = pending;
      void pending
        .then((connection) => {
          if (current()) this.#instance = connection;
          return connection.closed;
        })
        .catch(() => undefined)
        .then(() => {
          if (current()) this.#clear();
        });
    }
    return this.#pending;
  }

  get #allDetached(): boolean {
    return (
      (this.#warmedByPreview || this.detached.size > 0) && this.detached.size === this.sessions.size
    );
  }

  submitTurn<T>(signal?: AbortSignal) {
    return (operation: Parameters<typeof submitAcpTurn<T>>[0]): Promise<T> =>
      submitAcpTurn(operation, (agent) => !signal?.aborted && this.#refreshModel(agent));
  }

  async getForLoad() {
    if (this.#instance?.routeChanged && this.isIdle(1) && this.#instance.canRestoreSessions)
      return this.getForTurn();
    return this.get();
  }

  async getForTurn(readVersion?: () => Promise<string | undefined>): Promise<AcpConnection> {
    const agent = await this.get();
    const current = agent.initialization.agentInfo?.version;
    const version = current && readVersion ? await readVersion() : undefined;
    const changed = await agent.routeChanged?.();
    if ((!changed && (!version || version === current)) || this.#instance !== agent) return agent;
    if (
      (this.sessions.size > 0 && !agent.canRestoreSessions) ||
      !this.isIdle(1) ||
      this.#previews > 0 ||
      agent.hasBackgroundWork() ||
      this.subagents.hasWork() ||
      [...this.sessions.values()].some((id) => agent.isAwaitingCancellation(id))
    )
      throw new Error(
        changed
          ? "供应商已更改，请等待当前任务结束后重试"
          : "Agent 已更新，请等待当前任务结束后重试",
      );
    // 旧进程仍报告启动时的版本。先释放连接，下一次加载沿用存储中的原生会话 ID。
    this.#clear();
    agent.close();
    return this.get();
  }

  #refreshModel(agent: AcpConnection): boolean {
    const now = Date.now();
    if (
      this.#closed ||
      this.#instance !== agent ||
      nativeAcpModelRefresh.has(agent) ||
      now < this.#nextModelRefresh ||
      this.#previews > 0 ||
      !this.isIdle() ||
      !agent.canRestoreSessions ||
      agent.hasBackgroundWork() ||
      this.subagents.hasWork() ||
      [...this.sessions.values()].some((id) => agent.isAwaitingCancellation(id))
    )
      return false;
    // 回合尚未发送且所有绑定可恢复。重连沿用原生会话 ID，并限制未知模型反复启动进程。
    this.#nextModelRefresh = now + 10_000;
    this.#clear();
    agent.close();
    return true;
  }

  recycleIdle(): void {
    const agent = this.#instance;
    if (
      !agent ||
      this.#closed ||
      this.#previews > 0 ||
      !this.isIdle() ||
      agent.hasBackgroundWork() ||
      this.subagents.hasWork()
    )
      return;
    if (agent.recycleAbandoned()) {
      this.#clear();
      return;
    }
    // 普通退订不能销毁不可恢复的会话，即使所有视图都关闭或连接已满。
    // 全部绑定均为已结束的临时任务时，无需恢复能力也能整体回收。
    // 混有持久任务的连接仍保持保守策略，不能丢失无法恢复的上下文。
    const disposable = this.#allDetached && this.#disposable.size === this.sessions.size;
    if (this.sessions.size && !agent.canRestoreSessions && !disposable) return;
    if (this.detached.size && agent.atSessionCapacity) {
      this.#clear();
      agent.close();
    } else if (this.#allDetached && !this.#idleTimer) {
      this.#idleTimer = setTimeout(() => {
        this.#idleTimer = undefined;
        if (
          this.#instance === agent &&
          this.#previews === 0 &&
          this.isIdle() &&
          this.#allDetached &&
          !agent.hasBackgroundWork() &&
          !this.subagents.hasWork()
        ) {
          this.#clear();
          agent.close();
        }
      }, IDLE_CONNECTION_MS);
      this.#idleTimer.unref();
    } else if (!this.#allDetached) {
      this.#clearTimer();
    }
  }

  #clearTimer(): void {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #clear(): void {
    this.#clearTimer();
    this.#pending = undefined;
    this.#instance = undefined;
    this.#warmedByPreview = false;
    this.sessions.clear();
    this.subagents.clear();
    this.detached.clear();
    this.#disposable.clear();
    this.onClear();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearTimer();
    const connection = await this.#pending?.catch(() => undefined);
    connection?.close();
  }
}
