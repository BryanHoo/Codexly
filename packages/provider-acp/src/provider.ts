import { join } from "node:path";
import { HistoricalTaskAttachments } from "@codexly/core/task-attachments";
import { randomUUID } from "node:crypto";
import { createAcpTaskManagement, type AcpTaskManagement } from "./task-management.js";
import * as taskSnapshot from "./task-snapshot.js";
import * as core from "@codexly/core";
import type { AcpBackgroundTarget, AcpConfigOption } from "@codexly/protocol";
import type { AcpConfigValues, AgentEngine, AgentTurnOptions, AgentTurn } from "@codexly/protocol";
import type { AcpConnection, AcpClientCallbacks } from "./connection.js";
import type { AcpHistory } from "./history.js";
import type { AcpReplay } from "./replay.js";
import { rewindAcpTurn } from "./session-rewind.js";
import { acpSessionCallbacks, publishAcpSessionState } from "./provider-session-events.js";
import { loadAcpSession, type AcpRepair, type AcpSessionInitializer } from "./session-loading.js";
import type { AcpSessionInitialization } from "./session-initialization.js";
import { AcpEventProjection } from "./event-projection.js";
import { AcpPermissions } from "./permissions.js";
import { AcpElicitations } from "./elicitation.js";
import { acpCapabilities, discoverAcpModels } from "./provider-discovery.js";
import { applyAcpConfig, applyAcpInitialConfig, configureAcpTurn } from "./configuration.js";
import { prepareAcpPrompt, sendAcpPrompt } from "./turn-submission.js";
import { steerAcpTurn } from "./steering.js";
import { withTaskContinuation } from "./task-continuation.js";
import { idleAcpTask, patchAcpLocalTask, startAcpLocalTask } from "./task-creation.js";
import { generateProviderText } from "./text-generation.js";
import { acpGoalControls } from "./goal.js";
import type { AcpSessionMetadata } from "./session-metadata.js";
import { activateAcpTurn, publishAcpTurnPreparation, settleAcpTurn } from "./turn-persistence.js";
import { AcpHistoryUse } from "./history-use.js";
import { AcpSubagentBackground } from "./subagent-background.js";
import { AcpProviderConnection } from "./provider-connection.js";
import type { AcpTurnDiagnostic } from "./agent-launcher.js";
import type { AcpCommandOutputHub } from "./command-output.js";
import { abortStartup } from "./abort-startup.js";
export class AcpAgentProvider implements core.AgentExecutionAdapter {
  readonly #listeners = new Map<core.AgentProviderEventListener, boolean>();
  readonly #ephemeral = new Map<string, core.LocalTask>();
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
  prepareTaskTitle?: (task: core.LocalTask, input: core.AgentProviderTurnInput) => Promise<void>;
  publishTaskTitle(id: string, title: string): void {
    this.#emit({ type: "task.metadata_changed", taskId: id, payload: { title } });
  }
  hasPendingTurn = (id: string): boolean => this.#active.has(id);
  constructor(
    readonly engine: AgentEngine,
    readonly scope: core.AgentTaskScope,
    readonly store: core.LocalCatalogStore,
    readonly history: AcpHistory,
    connect: (callbacks: AcpClientCallbacks) => Promise<AcpConnection>,
    readonly initializeSession?: AcpSessionInitializer,
    readonly initialization?: AcpSessionInitialization,
    readonly beginForeground?: () => () => void,
    readonly onDiagnostic?: (entry: AcpTurnDiagnostic) => void,
    commandOutput?: AcpCommandOutputHub,
    checkEnabled?: () => Promise<void>,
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
        serial: this.#serial.bind(this),
        reload: async (id) => this.#load(await this.#task(id), false, true),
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
      checkEnabled,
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
  readStoredHistory = (task: core.LocalTask, signal: AbortSignal) =>
    this.#link.readStored(task, this.history, this.#replays, signal);
  subscribeEvents(
    listener: core.AgentProviderEventListener,
    options?: core.AgentProviderEventSubscriptionOptions,
  ): () => void {
    this.#listeners.set(listener, options?.includeEphemeral === true);
    return () => this.#listeners.delete(listener);
  }
  readonly #emit: core.AgentProviderEventListener = (event) => {
    for (const [listener, include] of this.#listeners)
      if (!this.#ephemeral.has(event.taskId) || include)
        listener({ ...event, provider: this.engine });
  };
  async #task(id: string): Promise<core.LocalTask> {
    return this.#ephemeral.get(id) ?? this.#management.readTask(id);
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
    task: core.LocalTask,
    config: boolean | AcpConfigValues = false,
    repairHistory: AcpRepair = false,
    signal?: AbortSignal,
    directoryPaths?: readonly string[],
    prepared?: AcpConnection,
  ) {
    const ephemeral = this.#ephemeral.has(task.id);
    const connect = () => (prepared ? Promise.resolve(prepared) : this.#link.getForLoad());
    const connection = await loadAcpSession(task, config === true, {
      ...(signal === undefined ? {} : { signal }),
      ...(directoryPaths === undefined ? {} : { directoryPaths }),
      ...(typeof config === "object" ? { modelOverrides: config } : {}),
      hasSubagentWork: (sessionId) => this.#link.subagents.hasWork(sessionId),
      sessions: this.#link.sessions,
      needsDefaults: this.#needsDefaults,
      replays: this.#replays,
      ephemeral,
      repairHistory,
      history: this.history,
      ...(this.initialization ? { initialization: this.initialization } : {}),
      ...(this.initializeSession ? { initialize: this.initializeSession } : {}),
      agent: () => abortStartup(this.#historyUse.connect(task.id, connect, ephemeral), signal),
      patch: (patch) => patchAcpLocalTask(this.store, this.#ephemeral, task.id, patch),
      store: this.store,
      updated: publishAcpSessionState.bind(undefined, this.#link, this.#emit),
    });
    this.#link.detached.delete(task.id);
    return connection;
  }
  startTask(options: core.StartAgentTaskOptions = {}) {
    if (this.#closed) return Promise.reject(new Error("ACP Provider 已关闭"));
    return startAcpLocalTask(this.engine, this.scope, options, this.store, this.#ephemeral);
  }
  readTask(id: string, input: core.ReadAgentTaskInput = {}) {
    return this.#serial(id, async () => {
      input.signal?.throwIfAborted();
      const task = await this.#task(id);
      return taskSnapshot.readAcpTaskSnapshot(task, input, {
        external: !(await this.#historyUse.retain(id, this.#ephemeral.has(id))),
        engine: this.engine,
        history: this.history,
        store: this.store,
        onPreviewRestored: this.publishTaskTitle.bind(this, id),
        // CodeFree 首发默认配置留到发送时处理，历史读取可以独立恢复原会话。
        load: (repair, current, signal) =>
          this.#load(current, current.provider === "acp-codefree-o", repair, signal),
        restore: (run) => this.#serial(id, async () => run(await this.#task(id))),
        emit: this.#emit,
        active: () => this.#active.get(id),
        background: this.#background,
        needsReplay: () => this.#link.needsReplay(task, this.history),
        pending: () => [...this.#permissions.list(id), ...this.#elicitations.list(id)],
        contextUsage: () => this.#link.contextUsage(id),
        sessionState: () => this.#link.sessionState(id),
      });
    });
  }
  startTurn: core.AgentExecutionAdapter["startTurn"] = this.#startTurn.bind(this);
  #startTurn(
    id: string,
    originalInput: core.AgentProviderTurnInput,
    options: Partial<Pick<AgentTurnOptions, "model" | "reasoningEffort">>,
    signal?: AbortSignal,
    initialConfig?: AcpConfigValues,
    startedAt = new Date().toISOString(),
  ): Promise<AgentTurn> {
    const releaseStartup = this.beginForeground?.();
    const submit = this.#link.submitTurn<AgentTurn>(signal);
    let clearPreparation: (() => void) | undefined;
    return submit((submitted, onRollback) =>
      this.#serial(id, async () => {
        signal?.throwIfAborted();
        // 上次回答若因真正的存储故障滞留，用户继续发送时只先补写历史。
        const recover = this.#failedCommits.get(id);
        if (recover) await recover();
        if (this.#active.has(id))
          throw new core.AgentTurnNotSubmittedError("任务已有运行中或待持久化回合");
        const task = await this.#task(id);
        if (task.archived) throw new core.AgentTurnNotSubmittedError("请先取消归档再继续聊天");
        if (signal) clearPreparation = publishAcpTurnPreparation(id, this.#emit);
        const agent = await abortStartup(this.#link.getForTurn(this.readRuntimeVersion), signal);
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
        await this.#load(
          task,
          initialConfig !== undefined || originalInput.acpConfigOverrides,
          false,
          signal,
          originalInput.directories?.map(({ path }) => path),
          agent,
        );
        const sessionId = this.#link.sessions.get(id);
        if (!sessionId) throw new Error("ACP 会话绑定缺失");
        const ephemeral = this.#ephemeral.has(id);
        const initialization = ephemeral ? undefined : this.initialization;
        if (initialConfig !== undefined) {
          if (await this.history.hasTurns(id))
            throw new core.AgentTurnNotSubmittedError("任务已有历史，请使用现有会话继续聊天");
          await applyAcpInitialConfig(
            agent,
            { ...task, sessionId },
            initialConfig,
            initialization,
            signal,
          );
          this.#needsDefaults.delete(id);
        }
        await configureAcpTurn(
          agent,
          sessionId,
          { ...options, overrides: originalInput.acpConfigOverrides },
          task,
          initialization,
          signal,
        );
        signal?.throwIfAborted();
        if (!ephemeral) await this.prepareTaskTitle?.(task, originalInput);
        await this.#background.flush(id);
        await agent.assertCurrentRoute();
        await activateAcpTurn(
          !ephemeral && task.sessionId ? this.history : undefined,
          this.store,
          this.#ephemeral,
          { ...task, sessionId },
          initialization,
          signal,
        );
        const projection = new AcpEventProjection(
          id,
          randomUUID(),
          this.#emit,
          true,
          ephemeral ? undefined : () => this.history.cache.content(id),
          startedAt,
        );
        this.#background.bindCommandOutput(projection);
        this.#active.set(id, projection);
        projection.userMessage(`acp:message:user:${randomUUID()}`, originalInput.text, attachments);
        const turn = projection.snapshot();
        clearPreparation = undefined;
        this.#emit({ type: "turn.started", taskId: id, turnId: turn.id, payload: { turn } });
        submitted();
        const settlement = sendAcpPrompt(
          agent,
          sessionId,
          prompt,
          projection,
          this.onDiagnostic,
          () => this.#permissions.list(id).length > 0 || this.#elicitations.list(id).length > 0,
        ).then((final) => {
          this.#permissions.finishTurn(id, final.id);
          this.#elicitations.finishTurn(id, final.id);
          return settleAcpTurn(
            this.history,
            projection,
            final,
            prompt,
            ephemeral,
            () => patchAcpLocalTask(this.store, this.#ephemeral, id, idleAcpTask()),
            this.#failedCommits,
            this.#active,
          );
        });
        this.#settlements.add(settlement);
        this.#taskSettlements.set(id, settlement);
        void settlement.finally(() => {
          this.#settlements.delete(settlement);
          this.#taskSettlements.delete(id);
          this.#link.recycleIdle();
        });
        return turn;
      }),
    ).finally(() => {
      clearPreparation?.();
      releaseStartup?.();
    });
  }
  steerTurn(id: string, turnId: string, input: core.AgentProviderTurnInput): Promise<void> {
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
  rewindLastTurn(id: string, expected: string) {
    return this.#serial(id, async () => {
      if (this.#active.has(id) || this.#failedCommits.has(id))
        throw new Error("任务仍在运行或等待持久化");
      await rewindAcpTurn(await this.#task(id), expected, this.#link, this.history);
    });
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
    input: core.AgentProviderTurnInput,
    initialConfig?: AcpConfigValues,
    signal?: AbortSignal,
  ): Promise<AgentTurn> {
    await abortStartup(this.#taskSettlements.get(id) ?? Promise.resolve(), signal);
    return this.#startTurn(id, input, {}, signal, initialConfig);
  }
  async readTaskAttachment(id: string, attachmentId: string) {
    await this.#task(id);
    return this.#historyUse.readAttachment(this.attachments, id, attachmentId);
  }
  async resolvePendingRequest(input: core.ResolvePendingRequestInput) {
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
