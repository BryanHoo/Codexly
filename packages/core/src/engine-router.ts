import { isAgentEngine } from "@codexly/protocol";
import type { AcpConfigValues } from "@codexly/protocol";
import type { AgentThreadMemory } from "@codexly/protocol";
import type { AgentEngine, AgentTask, ClaudePermissionMode } from "@codexly/protocol";
import type {
  AgentProvider,
  AgentProviderEventListener,
  AgentTaskScope,
  ListAgentTasksInput,
  StartAgentTaskOptions,
} from "./agent-provider.js";
import type { LocalCatalogStore, LocalTask } from "./local-catalog.js";
import { AgentTurnNotSubmittedError } from "./agent-provider.js";

function stopRequested(signal: AbortSignal): boolean {
  return signal.aborted;
}

export type AgentExecutionAdapter = Partial<AgentProvider> &
  Pick<AgentProvider, "startTask" | "readTask" | "startTurn" | "subscribeEvents">;

export function localTaskMetadata(task: LocalTask): AgentTask {
  if (!isAgentEngine(task.provider)) throw new Error("Unsupported task engine");
  return {
    engine: task.provider,
    id: task.id,
    projectId: task.projectId ?? "temporary",
    title: task.title || (task.preview ?? "新聊天"),
    pinned: task.pinned,
    updatedAt: new Date(task.updatedAt * 1000).toISOString(),
    workspacePath: task.cwd,
  };
}

export async function listLocalTasks(
  store: LocalCatalogStore,
  projectId: string | null,
  input: ListAgentTasksInput = {},
) {
  const page = await store.catalog("task.list", {
    projectId,
    ...(input.archived ? { archived: true } : {}),
    ...(input.completed ? { completed: true } : {}),
    ...(input.providers === undefined ? {} : { providers: input.providers }),
    ...(input.pinnedOnly ? { pinned: true } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.limit ? { limit: input.limit } : {}),
    ...(input.searchTerm ? { searchTerm: input.searchTerm } : {}),
  });
  return { ...page, data: page.data.map(localTaskMetadata) };
}

/** 应用身份负责路由，适配器只执行自己拥有的任务；全局当前选择不能影响历史任务。 */
export class EngineProjectRouter implements AgentProvider {
  readonly #submissions = new Map<
    string,
    {
      controller: AbortController;
      taskId?: string;
      turnId?: string;
      expires?: number;
    }
  >();

  #submission(key: string) {
    const now = Date.now();
    for (const [id, entry] of this.#submissions) {
      if (entry.expires !== undefined && entry.expires <= now) this.#submissions.delete(id);
    }
    let entry = this.#submissions.get(key);
    if (!entry) {
      if (this.#submissions.size >= 1024) throw new Error("ACP 提交数量达到上限");
      entry = { controller: new AbortController(), expires: now + 60_000 };
      this.#submissions.set(key, entry);
    }
    return entry;
  }

  async stopSubmission(key: string): Promise<void> {
    const entry = this.#submission(key);
    // 停止请求可能先到。保留短期记录，让随后抵达的同一次发送直接结束。
    entry.controller.abort();
    if (entry.taskId && entry.turnId) await this.interruptTurn(entry.taskId, entry.turnId);
  }
  readonly #ephemeral = new Map<string, AgentEngine>();
  readonly #listeners = new Map<AgentProviderEventListener, boolean>();
  readonly #taskAdapters = new Map<string, Promise<AgentExecutionAdapter>>();
  readonly #subscriptions = new Map<
    AgentEngine | AgentExecutionAdapter,
    { adapter: AgentExecutionAdapter; dispose: () => void; disposeEphemeral?: () => void }
  >();
  constructor(
    readonly scope: AgentTaskScope,
    readonly store: LocalCatalogStore,
    readonly adapters: Readonly<
      Record<AgentEngine, AgentExecutionAdapter | (() => AgentExecutionAdapter)>
    >,
    private readonly recoverTaskRead?: (
      task: LocalTask,
      error: unknown,
    ) => AgentExecutionAdapter | undefined,
  ) {}

  #adapter(engine: AgentEngine, alternate?: AgentExecutionAdapter): AgentExecutionAdapter {
    const source = alternate ?? this.adapters[engine];
    const adapter = typeof source === "function" ? source() : source;
    if (!adapter) throw new Error("ACP Agent 未注册");
    const key = alternate ?? engine;
    let subscription = this.#subscriptions.get(key);
    if (this.#listeners.size && subscription?.adapter !== adapter) {
      // 路由可比执行适配器存活更久；回收或断开后，先迁移订阅再调用新适配器。
      subscription?.dispose();
      subscription?.disposeEphemeral?.();
      subscription = {
        adapter,
        // 普通订阅沿用底层过滤：内部生成可绕过路由创建会话，不能只依赖路由的临时任务表。
        dispose: adapter.subscribeEvents((event) => {
          if (this.#ephemeral.has(event.taskId)) return;
          for (const [listener, includeEphemeral] of this.#listeners)
            if (!includeEphemeral) listener({ ...event, provider: engine });
        }),
      };
      this.#subscriptions.set(key, subscription);
    }
    // 仅有内部消费者时才额外订阅临时事件；独立派发以免普通任务事件重复送达。
    if (
      subscription &&
      !subscription.disposeEphemeral &&
      [...this.#listeners.values()].some(Boolean)
    ) {
      subscription.disposeEphemeral = adapter.subscribeEvents(
        (event) => {
          for (const [listener, includeEphemeral] of this.#listeners)
            if (includeEphemeral) listener({ ...event, provider: engine });
        },
        { includeEphemeral: true },
      );
    }
    return adapter;
  }

  async #task(id: string): Promise<LocalTask> {
    const task = await this.store.catalog("task.read", { id });
    if (!task || task.projectId !== (this.scope.kind === "temporary" ? null : this.scope.id))
      throw new Error("Task not found in this project");
    return task;
  }

  #engineMethod<K extends keyof AgentProvider>(
    engine: AgentEngine,
    key: K,
    alternate?: AgentExecutionAdapter,
  ): NonNullable<AgentProvider[K]> {
    return ((...args: unknown[]) => {
      // 任务身份查询含异步边界；实际执行时再取适配器，避免等待期间被回收的旧引用。
      const adapter = this.#adapter(engine, alternate),
        method = adapter[key];
      if (typeof method !== "function") throw new Error(`${engine} does not support ${key}`);
      return Reflect.apply(method, adapter, args) as unknown;
    }) as NonNullable<AgentProvider[K]>;
  }

  async #method<K extends keyof AgentProvider>(
    id: string,
    key: K,
  ): Promise<NonNullable<AgentProvider[K]>> {
    const ephemeral = this.#ephemeral.get(id);
    if (ephemeral) return this.#engineMethod(ephemeral, key);
    const task = await this.#task(id);
    if (!isAgentEngine(task.provider)) throw new Error("Unsupported task engine");
    return this.#engineMethod(task.provider, key, await this.#taskAdapters.get(id));
  }

  async startTask(options: StartAgentTaskOptions = {}) {
    const engine = options.engine ?? "codex";
    const task = await this.#engineMethod(engine, "startTask")(options);
    // 辅助任务没有持久目录记录，执行路由只保留到退订，不能放宽普通任务校验。
    if (options.ephemeral) this.#ephemeral.set(task.id, engine);
    return task;
  }
  getCapabilities(engine: AgentEngine = "codex") {
    return this.#engineMethod(engine, "getCapabilities")();
  }
  listModels(engine: AgentEngine = "codex") {
    return this.#engineMethod(engine, "listModels")();
  }
  listSkills(engine: AgentEngine = "codex") {
    return this.#engineMethod(engine, "listSkills")();
  }
  readSandboxMode() {
    return this.#engineMethod("codex", "readSandboxMode")();
  }

  async isTaskArchived(id: string): Promise<boolean | undefined> {
    // 管理状态由本地目录持有，精确查询无需启动引擎或读取会话历史。
    const task = await this.store.catalog("task.read", { id });
    return task?.projectId === (this.scope.kind === "temporary" ? null : this.scope.id)
      ? task.archived
      : undefined;
  }

  async readTaskMetadata(id: string): Promise<AgentTask | undefined> {
    const task = await this.store.catalog("task.read", { id });
    return task?.projectId === (this.scope.kind === "temporary" ? null : this.scope.id)
      ? localTaskMetadata(task)
      : undefined;
  }

  listTasks(input?: ListAgentTasksInput) {
    return listLocalTasks(
      this.store,
      this.scope.kind === "temporary" ? null : this.scope.id,
      input,
    );
  }

  subscribeEvents(
    listener: AgentProviderEventListener,
    options?: Parameters<AgentProvider["subscribeEvents"]>[1],
  ) {
    this.#listeners.set(listener, options?.includeEphemeral === true);
    try {
      this.#adapter("codex");
      this.#adapter("claude");
    } catch (error) {
      this.#listeners.delete(listener);
      this.#disposeSubscriptions();
      throw error;
    }
    return () => {
      this.#listeners.delete(listener);
      this.#disposeSubscriptions();
    };
  }

  #disposeSubscriptions(): void {
    if (![...this.#listeners.values()].some(Boolean)) {
      for (const subscription of this.#subscriptions.values()) {
        subscription.disposeEphemeral?.();
        delete subscription.disposeEphemeral;
      }
    }
    if (this.#listeners.size) return;
    for (const subscription of this.#subscriptions.values()) subscription.dispose();
    this.#subscriptions.clear();
  }

  async updateTaskPermissionMode(id: string, mode: ClaudePermissionMode) {
    return (await this.#method(id, "updateTaskPermissionMode"))(id, mode);
  }
  async readSessionConfiguration(id: string) {
    return (await this.#method(id, "readSessionConfiguration"))(id);
  }
  async cancelBackground(...args: Parameters<NonNullable<AgentProvider["cancelBackground"]>>) {
    return (await this.#method(args[0], "cancelBackground"))(...args);
  }
  async rewindLastTurn(taskId: string, expectedTurnId: string) {
    return (await this.#method(taskId, "rewindLastTurn"))(taskId, expectedTurnId);
  }
  async readSessionState(id: string) {
    return (await this.#method(id, "readSessionState"))(id);
  }
  async setSessionConfiguration(id: string, configId: string, value: string | boolean) {
    return (await this.#method(id, "setSessionConfiguration"))(id, configId, value);
  }
  async readTask(id: string, input?: Parameters<AgentProvider["readTask"]>[1]) {
    const ephemeral = this.#ephemeral.get(id);
    if (ephemeral) return this.#adapter(ephemeral).readTask(id, input);
    const task = await this.#task(id);
    if (!isAgentEngine(task.provider)) throw new Error("Unsupported task engine");
    const current = this.#taskAdapters.get(id);
    if (current) return this.#adapter(task.provider, await current).readTask(id, input);
    const engine = task.provider;
    const primary = this.#adapter(engine);
    try {
      if (input?.checkWriteAccess !== "background" || !this.recoverTaskRead)
        return await primary.readTask(id, input);
      return await primary.readTask(id, {
        ...input,
        recoverWriteAccess: async (error) => {
          input.signal?.throwIfAborted();
          const pending = this.#recoverTaskAdapter(task, primary, error);
          if (!pending) return undefined;
          const alternate = this.#adapter(engine, await pending);
          input.signal?.throwIfAborted();
          // 首屏检查点已交付。备用连接只确认写入权，结果沿原事件流发送。
          const snapshot = await alternate.readTask(id, {
            checkWriteAccess: true,
            ...(input.signal && { signal: input.signal }),
          });
          return snapshot?.writeAccess === "checking" ? undefined : snapshot?.writeAccess;
        },
      });
    } catch (error) {
      input?.signal?.throwIfAborted();
      const pending = this.#recoverTaskAdapter(task, primary, error);
      if (!pending) throw error;
      return this.#adapter(engine, await pending).readTask(id, input);
    }
  }

  #recoverTaskAdapter(task: LocalTask, primary: AgentExecutionAdapter, error: unknown) {
    const current = this.#taskAdapters.get(task.id);
    if (current) return current;
    const alternate = this.recoverTaskRead?.(task, error);
    if (!alternate) return undefined;
    // 同一任务的详情、队列和问答可能同时读取。先释放原适配器，再统一转入恢复连接。
    const pending = Promise.resolve(primary.unsubscribeTask?.(task.id)).then((status) => {
      if (status === "busy") throw error;
      return alternate;
    });
    this.#taskAdapters.set(task.id, pending);
    void pending.catch(() => this.#taskAdapters.delete(task.id));
    return pending;
  }
  /** 未打开详情直接提交，或已打开的会话更换了账号时，首次恢复也可能发生在发送前。
   * 仅在适配器确认尚未提交时匹配恢复错误，传输失败和已提交回合绝不重试。 */
  async #submit<T>(id: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (
        !(error instanceof AgentTurnNotSubmittedError) ||
        !error.cause ||
        !this.recoverTaskRead ||
        this.#taskAdapters.has(id) ||
        this.#ephemeral.has(id)
      )
        throw error;
      const task = await this.#task(id).catch(() => undefined);
      if (task?.provider !== "codex" || !task.sessionId) throw error;
      const retry = this.#recoverTaskAdapter(task, this.#adapter(task.provider), error.cause);
      if (!retry) throw error;
      await retry;
      return run();
    }
  }
  async startTurn(...args: Parameters<AgentProvider["startTurn"]>) {
    if (this.#ephemeral.has(args[0])) return (await this.#method(args[0], "startTurn"))(...args);
    const task = await this.#task(args[0]);
    if (!isAgentEngine(task.provider)) throw new Error("Unsupported task engine");
    if (task.provider === "codex" && !task.title && !task.preview) {
      const input = args[1];
      const preview =
        input.text.trim() ||
        ([...input.skills, ...input.files, ...input.textAttachments]
          .map((item) => item.name.trim())
          .find(Boolean) ??
          (input.images.length ? "图片任务" : ""));
      // 先落盘再启动执行；辅助生成失败、取消或应用退出都不能丢失已经展示的用户输入。
      if (preview)
        await this.store.catalog("task.preview", { id: task.id, preview: preview.slice(0, 2048) });
    }
    return this.#submit(task.id, async () => (await this.#method(task.id, "startTurn"))(...args));
  }
  async startConfiguredTurn(
    taskId: string,
    input: Parameters<AgentProvider["startTurn"]>[1],
    initialConfig?: AcpConfigValues,
  ) {
    const entry =
      input.submissionKey === undefined ? undefined : this.#submission(input.submissionKey);
    if (entry?.controller.signal.aborted) throw new AgentTurnNotSubmittedError("ACP 提交已取消");
    if (entry && entry.expires === undefined)
      throw new AgentTurnNotSubmittedError("ACP 提交正在进行");
    if (entry) {
      entry.taskId = taskId;
      delete entry.expires;
    }
    try {
      const turn = await this.#submit(taskId, async () => {
        const execute = await this.#method(taskId, "startConfiguredTurn").catch(
          (cause: unknown) => {
            // 路由和端口解析失败发生在 prompt 前。
            throw new AgentTurnNotSubmittedError("ACP 任务执行端口不可用", { cause });
          },
        );
        if (!entry)
          return initialConfig === undefined
            ? await execute(taskId, input)
            : await execute(taskId, input, initialConfig);
        if (entry.controller.signal.aborted) throw new AgentTurnNotSubmittedError("ACP 提交已取消");
        return execute(taskId, input, initialConfig, entry.controller.signal);
      });
      if (!entry) return turn;
      entry.turnId = turn.id;
      if (stopRequested(entry.controller.signal)) await this.interruptTurn(taskId, turn.id);
      return turn;
    } finally {
      if (entry) entry.expires = Date.now() + 60_000;
    }
  }
  async stopSession(taskId: string, backgroundTaskId?: string) {
    return (await this.#method(taskId, "stopSession"))(taskId, backgroundTaskId);
  }
  async interruptTurn(...args: Parameters<AgentProvider["interruptTurn"]>) {
    return (await this.#method(args[0], "interruptTurn"))(...args);
  }
  async resolvePendingRequest(...args: Parameters<AgentProvider["resolvePendingRequest"]>) {
    return (await this.#method(args[0].taskId, "resolvePendingRequest"))(...args);
  }
  async archiveTask(...args: Parameters<AgentProvider["archiveTask"]>) {
    this.#assertTaskNotStarting(args[0]);
    return (await this.#method(args[0], "archiveTask"))(...args);
  }
  async unarchiveTask(...args: Parameters<AgentProvider["unarchiveTask"]>) {
    return (await this.#method(args[0], "unarchiveTask"))(...args);
  }
  async deleteTask(...args: Parameters<AgentProvider["deleteTask"]>) {
    this.#assertTaskNotStarting(args[0]);
    await (
      await this.#method(args[0], "deleteTask")
    )(...args);
    this.#taskAdapters.delete(args[0]);
  }
  #assertTaskNotStarting(taskId: string): void {
    for (const entry of this.#submissions.values()) {
      if (entry.taskId === taskId && entry.expires === undefined) throw new Error("任务正在启动");
    }
  }
  async renameTask(...args: Parameters<AgentProvider["renameTask"]>) {
    return (await this.#method(args[0], "renameTask"))(...args);
  }
  async pinTask(...args: Parameters<AgentProvider["pinTask"]>) {
    return (await this.#method(args[0], "pinTask"))(...args);
  }
  async forkTask(...args: Parameters<AgentProvider["forkTask"]>) {
    return (await this.#method(args[0], "forkTask"))(...args);
  }
  async compactTask(...args: Parameters<AgentProvider["compactTask"]>) {
    return (await this.#method(args[0], "compactTask"))(...args);
  }
  async clearGoal(...args: Parameters<AgentProvider["clearGoal"]>) {
    return (await this.#method(args[0], "clearGoal"))(...args);
  }
  async readGoal(...args: Parameters<AgentProvider["readGoal"]>) {
    return (await this.#method(args[0], "readGoal"))(...args);
  }
  async updateGoal(...args: Parameters<AgentProvider["updateGoal"]>) {
    return (await this.#method(args[0], "updateGoal"))(...args);
  }
  async listMcpServers(...args: Parameters<AgentProvider["listMcpServers"]>) {
    return (await this.#method(args[0], "listMcpServers"))(...args);
  }
  async readThreadMemory(taskId: string): Promise<AgentThreadMemory> {
    const engine = this.#ephemeral.get(taskId) ?? (await this.#task(taskId)).provider;
    // Claude 没有此实验能力，不能因查看上下文启动 Codex。
    if (engine !== "codex") return { status: "unsupported", summary: null };
    return (
      this.#adapter(engine).readThreadMemory?.(taskId) ?? { status: "unsupported", summary: null }
    );
  }
  async listBackgroundTerminals(...args: Parameters<AgentProvider["listBackgroundTerminals"]>) {
    return (await this.#method(args[0], "listBackgroundTerminals"))(...args);
  }
  async readTaskAttachment(...args: Parameters<AgentProvider["readTaskAttachment"]>) {
    return (await this.#method(args[0], "readTaskAttachment"))(...args);
  }
  async reloadMcpServers(...args: Parameters<AgentProvider["reloadMcpServers"]>) {
    return (await this.#method(args[0], "reloadMcpServers"))(...args);
  }
  async startReview(...args: Parameters<AgentProvider["startReview"]>) {
    return (await this.#method(args[0], "startReview"))(...args);
  }
  async steerTurn(...args: Parameters<AgentProvider["steerTurn"]>) {
    return (await this.#method(args[0], "steerTurn"))(...args);
  }
  async updateTurnApprovalsReviewer(
    ...args: Parameters<AgentProvider["updateTurnApprovalsReviewer"]>
  ) {
    return (await this.#method(args[0], "updateTurnApprovalsReviewer"))(...args);
  }
  async terminateBackgroundTerminal(
    ...args: Parameters<AgentProvider["terminateBackgroundTerminal"]>
  ) {
    return (await this.#method(args[0], "terminateBackgroundTerminal"))(...args);
  }
  async unsubscribeTask(...args: Parameters<AgentProvider["unsubscribeTask"]>) {
    try {
      return await (
        await this.#method(args[0], "unsubscribeTask")
      )(...args);
    } finally {
      this.#ephemeral.delete(args[0]);
    }
  }
  async uploadFeedback(...args: Parameters<AgentProvider["uploadFeedback"]>) {
    return (await this.#method(args[0], "uploadFeedback"))(...args);
  }
}
