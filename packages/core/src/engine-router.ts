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
    const primary = this.#adapter(task.provider);
    try {
      return await primary.readTask(id, input);
    } catch (error) {
      input?.signal?.throwIfAborted();
      let pending = this.#taskAdapters.get(id);
      if (!pending) {
        const alternate = this.recoverTaskRead?.(task, error);
        if (!alternate) throw error;
        // 同一任务的详情、队列和问答可能同时读取。先释放原适配器，再统一转入恢复连接。
        pending = Promise.resolve(primary.unsubscribeTask?.(id)).then((status) => {
          if (status === "busy") throw error;
          return alternate;
        });
        this.#taskAdapters.set(id, pending);
        void pending.catch(() => this.#taskAdapters.delete(id));
      }
      return this.#adapter(task.provider, await pending).readTask(id, input);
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
    return this.#engineMethod(
      task.provider,
      "startTurn",
      await this.#taskAdapters.get(task.id),
    )(...args);
  }
  async startConfiguredTurn(
    taskId: string,
    input: Parameters<AgentProvider["startTurn"]>[1],
    initialConfig?: AcpConfigValues,
  ) {
    const execute = await this.#method(taskId, "startConfiguredTurn").catch((cause: unknown) => {
      // 路由和端口解析失败发生在 prompt 前；进入执行端后的错误不能在这里重分类。
      throw new AgentTurnNotSubmittedError("ACP 任务执行端口不可用", { cause });
    });
    return initialConfig === undefined
      ? execute(taskId, input)
      : execute(taskId, input, initialConfig);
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
    return (await this.#method(args[0], "archiveTask"))(...args);
  }
  async unarchiveTask(...args: Parameters<AgentProvider["unarchiveTask"]>) {
    return (await this.#method(args[0], "unarchiveTask"))(...args);
  }
  async deleteTask(...args: Parameters<AgentProvider["deleteTask"]>) {
    await (
      await this.#method(args[0], "deleteTask")
    )(...args);
    this.#taskAdapters.delete(args[0]);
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
