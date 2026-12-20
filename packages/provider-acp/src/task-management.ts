import {
  localTaskMetadata,
  type LocalCatalogStore,
  type AgentTaskScope,
  type LocalTask,
  type AgentProviderEventListener,
} from "@codexly/core";
import type { HistoricalTaskAttachments } from "@codexly/core/task-attachments";
import type { AcpHistory } from "./history.js";
import type { AcpSessionInitialization } from "./session-initialization.js";
import type { AcpConnection } from "./connection.js";
import type { AcpEventProjection } from "./event-projection.js";
import type { AcpProviderConnection } from "./provider-connection.js";
import type { AcpSubagentBackground } from "./subagent-background.js";
import { publishAcpSessionState } from "./provider-session-events.js";
import { forkAcpTask, type ForkDependencies, type ForkPoint } from "./task-fork.js";
import type { AgentEngine } from "@codexly/protocol";
import { methods } from "@agentclientprotocol/sdk/unstable";
/** 应用目录删除时登记原生会话，原生清理在后台执行。调用方持有任务串行锁。 */
export class AcpTaskManagement {
  constructor(
    readonly engine: AgentEngine,
    readonly projectId: string | null,
    readonly store: LocalCatalogStore,
    readonly busy: (id: string) => boolean,
    readonly deleteNative: (task: LocalTask) => Promise<void>,
    readonly clear: (id: string) => Promise<void>,
    readonly emit: AgentProviderEventListener,
    private readonly forkDependencies?: (task: LocalTask) => ForkDependencies,
    private readonly connect?: () => Promise<AcpConnection>,
  ) {}
  async readTask(id: string): Promise<LocalTask> {
    const task = await this.store.catalog("task.read", { id });
    if (!task || task.provider !== this.engine || task.projectId !== this.projectId)
      throw new Error("任务不属于当前项目或引擎");
    return task;
  }
  #idle(id: string): void {
    if (this.busy(id)) throw new Error("任务仍在运行或等待持久化");
  }
  async forkTask(id: string, point: ForkPoint) {
    const source = await this.readTask(id);
    if (!this.forkDependencies) throw new Error("任务分支不可用");
    return forkAcpTask(source, point, this.forkDependencies(source));
  }
  async renameTask(id: string, title: string): Promise<void> {
    const current = await this.readTask(id);
    const normalized = title.trim();
    if (!normalized) throw new Error("任务名称不能为空");
    // 已持久化的同名标题无需重复写入或广播。预览不算正式标题，仍可手动保存成同名正式标题。
    if (current.title === normalized) return;
    // 原生会话可直接按 ID 改名，无需 load 回放。仅同步手动改名，避免生成标题抢占用户操作。
    const connection = current.sessionId ? await this.connect?.() : undefined;
    if (
      current.sessionId &&
      connection?.initialization.agentCapabilities?.sessionCapabilities?.title
    ) {
      const stored = await connection.transport.agent.request(
        methods.agent.session.setTitle,
        { sessionId: current.sessionId, title: normalized },
        { cancellationSignal: AbortSignal.timeout(5_000), stopWaitingOnCancel: true },
      );
      if (!stored.title.trim()) throw new Error("Agent 返回了空标题");
      title = stored.title;
    } else title = normalized;
    const task = await this.store.catalog("task.patch", { id, title });
    this.emit({ type: "task.metadata_changed", taskId: id, payload: { title: task.title } });
  }
  async pinTask(id: string, pinned: boolean) {
    await this.readTask(id);
    const task = localTaskMetadata(await this.store.catalog("task.patch", { id, pinned }));
    // 应用元数据也走共享 Provider 事件，避免原生交付层误用固定 Codex 的旧事件。
    this.emit({ type: "task.metadata_changed", taskId: id, payload: {} });
    return task;
  }
  async archiveTask(id: string): Promise<void> {
    const task = await this.readTask(id);
    this.#idle(id);
    if (task.status === "active") throw new Error("任务仍在运行");
    await this.store.catalog("task.patch", { id, archived: true, status: "idle" });
    this.emit({ type: "task.removed", taskId: id, payload: { reason: "archived" } });
  }
  async unarchiveTask(id: string) {
    await this.readTask(id);
    this.#idle(id);
    const task = localTaskMetadata(await this.store.catalog("task.patch", { id, archived: false }));
    this.emit({ type: "task.metadata_changed", taskId: id, payload: {} });
    return task;
  }
  async deleteTask(id: string): Promise<void> {
    const task = await this.readTask(id);
    this.#idle(id);
    if (task.status === "active") throw new Error("任务仍在运行");
    // 删除事务同时登记原生会话，防止清理失败或 Agent 不支持删除时重新导入。
    await this.store.catalog("task.remove", { id, hideNativeSession: true });
    try {
      await this.clear(id);
    } finally {
      // 目录删除已提交，即使清理文件失败，也要通知视图并尝试原生清理。
      this.emit({ type: "task.removed", taskId: id, payload: { reason: "deleted" } });
      void this.deleteNative(task).catch(() => undefined);
    }
  }
}

/** Provider 负责串行化，任务管理统一接管分支发布与目录清理使用的持久资源。 */
export function createAcpTaskManagement(
  provider: {
    engine: AgentEngine;
    scope: AgentTaskScope;
    store: LocalCatalogStore;
    history: AcpHistory;
    attachments: HistoricalTaskAttachments;
    initialization?: AcpSessionInitialization | undefined;
  },
  state: {
    link: AcpProviderConnection;
    active: ReadonlyMap<string, AcpEventProjection>;
    background: AcpSubagentBackground;
    needsDefaults: Set<string>;
    recover: (task: LocalTask) => Promise<AcpConnection>;
    emit: AgentProviderEventListener;
  },
): AcpTaskManagement {
  const { link, active, background, needsDefaults, recover, emit } = state;
  return new AcpTaskManagement(
    provider.engine,
    provider.scope.kind === "temporary" ? null : provider.scope.id,
    provider.store,
    (id) => active.has(id),
    async (task) => {
      if (task.sessionId) await (await link.get()).deleteSession(task.sessionId);
    },
    async (id) => {
      // 先切断迟到通知的路由，不能依赖原生删除成功或及时返回。
      link.forgetTask(id);
      needsDefaults.delete(id);
      await background.discard(id);
      await provider.initialization?.deleteTask(id);
      await provider.history.deleteTask(id);
      await provider.attachments.deleteTask(id);
    },
    emit,
    (source) => ({
      store: provider.store,
      history: provider.history,
      attachments: provider.attachments,
      activeTurnId: () => active.get(source.id)?.turnId,
      recover: () => recover(source),
      connect: () => link.get(),
      bind: (task, connection) => {
        if (!task.sessionId) return;
        link.sessions.set(task.id, task.sessionId);
        if (connection.canReplaySessions) connection.forkCursors.pendingReplays.add(task.sessionId);
        publishAcpSessionState(
          link,
          emit,
          task.sessionId,
          connection.readSessionState(task.sessionId),
        );
      },
    }),
    () => link.get(),
  );
}
