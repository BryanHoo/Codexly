import { join } from "node:path";
import { HistoricalTaskAttachments } from "@codexly/core/task-attachments";
import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { createAcpTaskManagement, type AcpTaskManagement } from "./task-management.js";
import * as taskSnapshot from "./task-snapshot.js";
import {
  AgentTurnNotSubmittedError,
  type AgentExecutionAdapter,
  type AgentTaskScope,
  type LocalCatalogStore,
  type LocalTask,
  type AgentProviderEventListener,
  type AgentProviderTurnInput,
  type StartAgentTaskOptions,
  type ReadAgentTaskInput,
  type ResolvePendingRequestInput,
  type AgentProviderEventSubscriptionOptions,
} from "@codexly/core";
import type { AcpBackgroundTarget, AcpConfigOption } from "@codexly/protocol";
import type { AcpConfigValues, AgentEngine, AgentTurnOptions, AgentTurn } from "@codexly/protocol";
import type { AcpConnection, AcpClientCallbacks } from "./connection.js";
import type { AcpHistory } from "./history.js";
import type { AcpReplay } from "./replay.js";
import { acpSessionCallbacks, publishAcpSessionState } from "./provider-session-events.js";
import { loadAcpSession, type AcpRepair, type AcpSessionInitializer } from "./session-loading.js";
import type { AcpSessionInitialization } from "./session-initialization.js";
import { AcpEventProjection } from "./event-projection.js";
import { AcpPermissions } from "./permissions.js";
import { AcpElicitations } from "./elicitation.js";
import { acpCapabilities, discoverAcpModels } from "./provider-discovery.js";
import { applyAcpConfig, configureAcpTurn } from "./configuration.js";
import { prepareAcpPrompt, sendAcpPrompt } from "./turn-submission.js";
import { steerAcpTurn } from "./steering.js";
import { withTaskContinuation } from "./task-continuation.js";
import { startAcpLocalTask } from "./task-creation.js";
import { generateProviderText } from "./text-generation.js";
import { acpGoalControls } from "./goal.js";
import type { AcpSessionMetadata } from "./session-metadata.js";
import { persistAcpTurn } from "./turn-persistence.js";
import { AcpHistoryUse } from "./history-use.js";
import { AcpSubagentBackground } from "./subagent-background.js";
import { AcpProviderConnection } from "./provider-connection.js";
import type { AcpTurnDiagnostic } from "./agent-launcher.js";
import type { AcpCommandOutputHub } from "./command-output.js";
export class AcpAgentProvider implements AgentExecutionAdapter {
  readonly #listeners = new Map<AgentProviderEventListener, boolean>();
  readonly #ephemeral = new Map<string, LocalTask>();
  readonly #taskSettlements = new Map<string, Promise<void>>();
  readonly #failedCommits = new Map<string, () => Promise<void>>();
  readonly #link: AcpProviderConnection;
  readonly #needsDefaults = new Set<string>();
  readonly #replays = new Map<string, AcpReplay>();
  readonly #active = new Map<string, AcpEventProjection>();
  readonly #settlements = new Set<Promise<void>>();
  readonly #operations = new Map<string, Promise<unknown>>();
  readonly #background: AcpSubagentBackground;
  readonly #historyUse: AcpHistoryUse;
  #closed = false;
  readonly #permissions: AcpPermissions;
  readonly #elicitations: AcpElicitations;
  readonly attachments: HistoricalTaskAttachments;
  readonly #management: AcpTaskManagement;
  readRuntimeVersion?: () => Promise<string | undefined>;
  prepareTaskTitle?: (task: LocalTask, input: AgentProviderTurnInput) => Promise<void>;
  publishTaskTitle(id: string, title: string): void {
    this.#emit({ type: "task.metadata_changed", taskId: id, payload: { title } });
  }
  hasPendingTurn = (id: string): boolean => this.#active.has(id);
  constructor(
    readonly engine: AgentEngine,
    readonly scope: AgentTaskScope,
    readonly store: LocalCatalogStore,
    readonly history: AcpHistory,
    connect: (callbacks: AcpClientCallbacks) => Promise<AcpConnection>,
    readonly initializeSession?: AcpSessionInitializer,
    readonly initialization?: AcpSessionInitialization,
    readonly beginForeground?: () => () => void,
    readonly onDiagnostic?: (entry: AcpTurnDiagnostic) => void,
    commandOutput?: AcpCommandOutputHub,
  ) {
    this.#historyUse = new AcpHistoryUse(history);
    this.#background = new AcpSubagentBackground(history, this.#emit, (id) =>
      this.#taskSettlements.get(id),
    );
    if (commandOutput) this.#background.commandOutput = (id) => commandOutput.forTask(scope.id, id);
    this.attachments = new HistoricalTaskAttachments(join(history.directory, "task-attachments"));
    this.#permissions = new AcpPermissions(scope.id, this.#emit);
    this.#elicitations = new AcpElicitations(scope.id, this.#emit);
    this.#link = new AcpProviderConnection(
      connect,
      acpSessionCallbacks({
        link: () => this.#link,
        engine,
        emit: this.#emit,
        active: this.#active,
        background: this.#background,
        ephemeral: this.#ephemeral,
        replays: this.#replays,
        permissions: this.#permissions,
        elicitations: this.#elicitations,
      }),
      (currentOperations = 0) =>
        this.#operations.size === currentOperations && this.#active.size === 0,
      () => {
        this.#needsDefaults.clear();
        this.#elicitations.clear();
        void this.#background.close().catch(() => undefined);
      },
    );
    this.#management = createAcpTaskManagement(this, {
      link: this.#link,
      active: this.#active,
      background: this.#background,
      needsDefaults: this.#needsDefaults,
      recover: (task) => this.#load(task, false, true),
      emit: this.#emit,
    });
  }
  preview<T>(run: (connection: AcpConnection) => Promise<T>): Promise<T> {
    return this.#link.preview(run);
  }
  subscribeEvents(
    listener: AgentProviderEventListener,
    options?: AgentProviderEventSubscriptionOptions,
  ): () => void {
    this.#listeners.set(listener, options?.includeEphemeral === true);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  readonly #emit: AgentProviderEventListener = (event) => {
    for (const [listener, include] of this.#listeners)
      if (!this.#ephemeral.has(event.taskId) || include)
        listener({ ...event, provider: this.engine });
  };
  async #task(id: string): Promise<LocalTask> {
    return this.#ephemeral.get(id) ?? this.#management.readTask(id);
  }
  async #patch(id: string, patch: Partial<LocalTask>): Promise<void> {
    const task = this.#ephemeral.get(id);
    if (task) {
      this.#ephemeral.set(id, { ...task, ...patch });
      return;
    }
    await this.store.catalog("task.patch", { ...patch, id });
  }
  #serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("ACP Provider 已关闭"));
    const operation = (this.#operations.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(action);
    this.#operations.set(id, operation);
    void operation
      .finally(() => {
        if (this.#operations.get(id) === operation) {
          this.#operations.delete(id);
          this.#link.recycleIdle();
        }
      })
      .catch(() => undefined);
    return operation;
  }
  async #load(
    task: LocalTask,
    explicitConfig: boolean | AcpConfigValues = false,
    repairHistory: AcpRepair = false,
  ) {
    const connection = await loadAcpSession(task, explicitConfig === true, {
      ...(typeof explicitConfig === "object" ? { modelOverrides: explicitConfig } : {}),
      sessions: this.#link.sessions,
      needsDefaults: this.#needsDefaults,
      replays: this.#replays,
      ephemeral: this.#ephemeral.has(task.id),
      repairHistory,
      history: this.history,
      ...(this.initialization ? { initialization: this.initialization } : {}),
      ...(this.initializeSession ? { initialize: this.initializeSession } : {}),
      agent: () =>
        this.#historyUse.connect(task.id, () => this.#link.get(), this.#ephemeral.has(task.id)),
      patch: (patch) => this.#patch(task.id, patch),
      store: this.store,
      updated: (connection, session) => {
        const state = connection.readSessionState(session);
        publishAcpSessionState(this.#link, session, state, this.#emit);
      },
    });
    this.#link.detached.delete(task.id);
    return connection;
  }
  startTask(options: StartAgentTaskOptions = {}) {
    if (this.#closed) return Promise.reject(new Error("ACP Provider 已关闭"));
    return startAcpLocalTask(this.engine, this.scope, options, this.store, this.#ephemeral);
  }
  readTask(id: string, input: ReadAgentTaskInput = {}) {
    return this.#serial(id, async () => {
      input.signal?.throwIfAborted();
      const task = await this.#task(id);
      await this.#historyUse.retain(id, this.#ephemeral.has(id));
      return taskSnapshot.readAcpTaskSnapshot(task, input, {
        engine: this.engine,
        history: this.history,
        store: this.store,
        onPreviewRestored: this.publishTaskTitle.bind(this, id),
        load: (repairHistory, current = task) => this.#load(current, false, repairHistory),
        restore: (run) => this.#serial(id, async () => run(await this.#task(id))),
        emit: this.#emit,
        active: () => this.#active.get(id),
        background: this.#background,
        needsReplay: async () =>
          !this.#link.sessions.has(id) && (await this.history.needsReplay(id)),
        pending: () => [...this.#permissions.list(id), ...this.#elicitations.list(id)],
        contextUsage: () => this.#link.contextUsage(id),
        sessionState: () => this.#link.sessionState(id),
      });
    });
  }
  startTurn: AgentExecutionAdapter["startTurn"] = this.#startTurn.bind(this);
  #startTurn(
    id: string,
    originalInput: AgentProviderTurnInput,
    options: Partial<Pick<AgentTurnOptions, "model" | "reasoningEffort">>,
    signal?: AbortSignal,
    initialConfig?: AcpConfigValues,
    startedAt = new Date().toISOString(),
  ): Promise<AgentTurn> {
    const releaseStartup = this.beginForeground?.();
    const submit = this.#link.submitTurn<AgentTurn>(signal);
    return submit((submitted, onRollback) =>
      this.#serial(id, async () => {
        // 上次回答若因真正的存储故障滞留，用户继续发送时只先补写历史。
        const recover = this.#failedCommits.get(id);
        if (recover) await recover();
        if (this.#active.has(id))
          throw new AgentTurnNotSubmittedError("任务已有运行中或待持久化回合");
        const task = await this.#task(id);
        const agent = await this.#link.getForTurn(this.readRuntimeVersion);
        const bound = this.#link.sessions.get(id);
        if (bound) agent.assertSessionReady(bound);
        const { prompt, attachments } = await withTaskContinuation(
          this,
          task,
          originalInput,
          initialConfig ?? originalInput.acpConfigOverrides,
          async (input) => ({
            prompt: await prepareAcpPrompt(agent, this.history.directory, id, input, onRollback),
            attachments: await this.attachments.prepare(id, input),
          }),
        );
        await this.#load(task, initialConfig !== undefined || originalInput.acpConfigOverrides);
        const sessionId = this.#link.sessions.get(id);
        if (!sessionId) throw new Error("ACP 会话绑定缺失");
        if (initialConfig !== undefined) {
          if (await this.history.hasTurns(id))
            throw new AgentTurnNotSubmittedError("任务已有历史，请使用现有会话继续聊天");
          // 配置和 prompt 共用任务串行锁；配置失败仍属于明确未发送，可沿用原提交身份重试。
          await applyAcpConfig(
            agent,
            sessionId,
            agent.readSessionState(sessionId).configOptions,
            initialConfig,
          );
          if (!this.#ephemeral.has(id))
            await this.initialization?.complete({ ...task, sessionId }, sessionId);
          this.#needsDefaults.delete(id);
        }
        await configureAcpTurn(
          agent,
          sessionId,
          { ...options, overrides: originalInput.acpConfigOverrides },
          task,
          this.#ephemeral.has(id) ? undefined : this.initialization,
        );
        await this.#patch(id, { status: "active", updatedAt: Math.floor(Date.now() / 1000) });
        signal?.throwIfAborted();
        if (!this.#ephemeral.has(id)) await this.prepareTaskTitle?.(task, originalInput);
        if (this.engine === "codex" && !this.#ephemeral.has(id))
          await this.initialization?.markFirstPrompt({ ...task, sessionId }, sessionId);
        await this.#background.flush(id);
        const projection = new AcpEventProjection(
          id,
          randomUUID(),
          this.#emit,
          true,
          this.#ephemeral.has(id) ? undefined : () => this.history.cache.content(id),
          startedAt,
        );
        this.#background.bindCommandOutput(projection);
        this.#active.set(id, projection);
        projection.userMessage(`acp:message:user:${randomUUID()}`, originalInput.text, attachments);
        const turn = projection.snapshot();
        this.#emit({ type: "turn.started", taskId: id, turnId: turn.id, payload: { turn } });
        if (signal?.aborted) {
          this.#active.delete(id);
          signal.throwIfAborted();
        }
        submitted();
        const settlement = sendAcpPrompt(
          agent,
          sessionId,
          prompt,
          projection,
          this.onDiagnostic,
          () => this.#permissions.list(id).length > 0 || this.#elicitations.list(id).length > 0,
        ).then((final) => this.#commitTurn(id, projection, final, prompt));
        this.#settlements.add(settlement);
        this.#taskSettlements.set(id, settlement);
        void settlement.finally(() => {
          this.#settlements.delete(settlement);
          this.#taskSettlements.delete(id);
          this.#link.recycleIdle();
        });
        return turn;
      }),
    ).finally(releaseStartup);
  }
  steerTurn(id: string, turnId: string, input: AgentProviderTurnInput): Promise<void> {
    return this.#serial(id, () =>
      steerAcpTurn(
        this.#link.instance,
        this.#link.sessions.get(id),
        this.#active.get(id),
        turnId,
        input,
        this.history.directory,
        this.attachments,
      ),
    );
  }
  async #commitTurn(
    id: string,
    projection: AcpEventProjection,
    final: AgentTurn,
    prompt: acp.ContentBlock[],
  ): Promise<void> {
    this.#permissions.finishTurn(id, final.id);
    this.#elicitations.finishTurn(id, final.id);
    if (this.#ephemeral.has(id)) {
      projection.publishCompletion(final);
      return;
    }
    const persist = persistAcpTurn(this.history, projection, final, prompt, () =>
      this.#patch(id, { status: "idle", updatedAt: Math.floor(Date.now() / 1000) }),
    );
    const commit = async () => {
      const stored = await persist();
      // 先释放活跃回合再公布持久化终态，订阅者会同步唤醒队列。
      this.#failedCommits.delete(id);
      this.#active.delete(id);
      projection.publishCompletion(stored);
    };
    try {
      await commit();
    } catch (error) {
      this.#failedCommits.set(id, commit);
      projection.storageFailed(error instanceof Error ? error.message : "暂不能保存对话。");
    }
  }
  generateText(text: string, model: string | undefined, signal: AbortSignal): Promise<string> {
    return generateProviderText(
      this,
      text,
      model,
      signal,
      this.#startTurn.bind(this),
      async (id) => {
        await this.#taskSettlements.get(id);
        if (!this.#closed) await this.unsubscribeTask(id);
      },
    );
  }
  forkTask(id: string, lastTurnId?: string, lastItemId?: string, idempotencyKey?: string) {
    return this.#serial(id, () =>
      this.#management.forkTask(id, { lastTurnId, lastItemId, idempotencyKey }),
    );
  }
  renameTask(id: string, title: string) {
    return this.#serial(id, () => this.#management.renameTask(id, title));
  }
  pinTask(id: string, pinned: boolean) {
    return this.#serial(id, () => this.#management.pinTask(id, pinned));
  }
  archiveTask(id: string) {
    return this.#serial(id, () => this.#management.archiveTask(id));
  }
  unarchiveTask(id: string) {
    return this.#serial(id, () => this.#management.unarchiveTask(id));
  }
  deleteTask(id: string) {
    return this.#serial(id, () => this.#management.deleteTask(id));
  }
  cancelBackground(id: string, target: AcpBackgroundTarget): Promise<void> {
    return this.#task(id).then(() => this.#link.cancelBackground(id, target));
  }
  readSessionState(id: string): Promise<AcpSessionMetadata> {
    return this.#serial(id, async () => {
      const { agent, sessionId } = await this.#loadBoundSession(id);
      return agent.readSessionState(sessionId);
    });
  }
  readSessionConfiguration(id: string): Promise<AcpConfigOption[]> {
    return this.readSessionState(id).then((state) => state.configOptions);
  }
  readonly #goals = acpGoalControls(
    (id) => this.#serial(id, () => this.#loadBoundSession(id)),
    this.readSessionState.bind(this),
    (listener) => this.subscribeEvents(listener),
  );
  readonly readGoal = this.#goals.readGoal;
  readonly updateGoal = this.#goals.updateGoal;
  readonly clearGoal = this.#goals.clearGoal;
  async #loadBoundSession(id: string) {
    const task = await this.#task(id);
    const agent = await this.#load(task);
    const sessionId = this.#link.sessions.get(id);
    if (!sessionId) throw new Error("ACP 会话绑定缺失");
    return { task, agent, sessionId };
  }
  async setSessionConfiguration(id: string, configId: string, value: string | boolean) {
    return this.#serial(id, async () => {
      const { task, agent, sessionId: session } = await this.#loadBoundSession(id);
      const current = agent.readSessionState(session).configOptions;
      const options = await applyAcpConfig(agent, session, current, { [configId]: value });
      if (!this.#ephemeral.has(id))
        await this.initialization?.saveConfiguration(task, session, options);
      return options;
    });
  }
  getCapabilities() {
    return acpCapabilities(this.engine);
  }
  listModels() {
    return discoverAcpModels(this);
  }
  async unsubscribeTask(id: string) {
    return this.#serial(id, async () => {
      if (
        !this.#ephemeral.has(id) &&
        (!this.#link.sessions.has(id) || this.#link.detached.has(id))
      ) {
        await this.#historyUse.release(id);
        return "notLoaded" as const;
      }
      if (this.#active.get(id)?.running || this.#failedCommits.has(id)) return "busy" as const;
      await this.#taskSettlements.get(id);
      await this.#background.flush(id);
      if (await this.#link.releaseSession(id, this.#ephemeral.has(id)))
        this.#needsDefaults.delete(id);
      this.#active.delete(id);
      this.#ephemeral.delete(id);
      await this.#historyUse.release(id);
      return "unsubscribed" as const;
    });
  }
  interruptTurn(id: string, turnId: string): Promise<void> {
    return this.#serial(id, async () => {
      await this.#task(id);
      const session = this.#link.sessions.get(id);
      const active = this.#active.get(id);
      const agent = this.#link.instance;
      if (!session || !agent || !active?.running || active.turnId !== turnId) return;
      // 先向 Agent 发出回合取消，再释放等待中的用户交互，避免 Agent 抢先继续执行。
      await agent.cancel(session);
      this.#permissions.cancelTurn(id, turnId);
      this.#elicitations.finishTurn(id, turnId);
    });
  }
  async startConfiguredTurn(
    id: string,
    input: AgentProviderTurnInput,
    initialConfig?: AcpConfigValues,
  ): Promise<AgentTurn> {
    await this.#taskSettlements.get(id);
    return this.#startTurn(id, input, {}, undefined, initialConfig);
  }
  async readTaskAttachment(id: string, attachmentId: string) {
    await this.#task(id);
    return this.#historyUse.readAttachment(this.attachments, id, attachmentId);
  }
  async resolvePendingRequest(input: ResolvePendingRequestInput) {
    await this.#task(input.taskId);
    return input.type === "mcp_elicitation"
      ? this.#elicitations.resolve(input)
      : this.#permissions.resolve(input);
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#permissions.close();
    this.#elicitations.clear();
    try {
      await this.#link.close();
      await Promise.allSettled(this.#operations.values());
      await Promise.all(this.#settlements);
      await this.#background.close();
    } finally {
      this.#listeners.clear();
      await this.#historyUse.close();
    }
  }
}
