import { ActiveTaskSnapshotRecoveryController } from "@codexly/frontend-core/task-snapshot-recovery";
import { CodexlyEventError, type AgentEventConnectionState } from "../event-client.js";
import type { AgentEvent, AgentTaskSnapshotResponse, EventCheckpoint } from "@codexly/protocol";
import { recordInternalWarning } from "@codexly/frontend-core/internal-diagnostics";
import type { CodexlyRuntimeClient } from "./project-runtime-history.js";
import {
  getActiveProjectTaskIds,
  hasActiveProjectTask,
  type TaskActivityMap,
} from "./task-activity.js";
import type { TaskStore } from "./task-store.js";

import {
  ProjectEventHistory,
  type ProjectEventRuntimeOptions,
  type RecoverTaskSnapshot,
} from "./project-runtime-history.js";

import { TaskEventTarget } from "./project-runtime-recovery.js";
import { TaskUnsubscribeRetryController } from "./task-unsubscribe-retry.js";

type ProjectRuntimeCallbacks = Readonly<{
  getTaskActivity: () => TaskActivityMap;
  onActivityEvent: (projectId: string, event: AgentEvent) => void;
  onIdle: (runtime: ProjectEventRuntime) => void;
  onSnapshot: (response: AgentTaskSnapshotResponse) => void;
}>;

export class ProjectEventRuntime {
  readonly #callbacks: ProjectRuntimeCallbacks;
  readonly #diagnostics: ProjectEventRuntimeOptions;
  readonly #client: CodexlyRuntimeClient;
  readonly #eventHistory: ProjectEventHistory;
  readonly #idleTimeoutMs: number;
  readonly #projectId: string;
  readonly #activeTaskRecovery: ActiveTaskSnapshotRecoveryController<AgentTaskSnapshotResponse>;
  readonly #taskUnsubscribe: TaskUnsubscribeRetryController;
  readonly #targets = new Map<TaskStore, TaskEventTarget>();
  #connectionCleanup: (() => void) | undefined;
  #connectionState: AgentEventConnectionState = "closed";
  #disposed = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #lastAccessAt = Date.now();
  #latestSequence = 0;
  #sessionId: string | undefined;
  #snapshotRecoveryRequired = false;
  #terminalConnectionError: Error | undefined;

  public constructor(
    projectId: string,
    client: CodexlyRuntimeClient,
    callbacks: ProjectRuntimeCallbacks,
    options: ProjectEventRuntimeOptions,
  ) {
    this.#projectId = projectId;
    this.#client = client;
    this.#callbacks = callbacks;
    this.#diagnostics = options;
    this.#idleTimeoutMs = options.idleTimeoutMs;
    this.#eventHistory = new ProjectEventHistory({
      maxBytes: options.maxEventHistoryBytes,
      maxEvents: options.maxEventHistoryEvents,
    });
    this.#activeTaskRecovery = new ActiveTaskSnapshotRecoveryController(
      async (taskId) => this.#client.readTask(this.#projectId, taskId, { summary: true }),
      (_taskId, response) => {
        this.#callbacks.onSnapshot(response);
      },
      (error) => {
        (this.#diagnostics.onWarning ?? recordInternalWarning)("snapshot_recovery_failed", error);
      },
    );
    this.#taskUnsubscribe = new TaskUnsubscribeRetryController(
      projectId,
      client,
      (error, taskId) => {
        (this.#diagnostics.onWarning ?? recordInternalWarning)("task_unsubscribe_failed", error, {
          projectId,
          taskId,
        });
      },
    );
  }

  public attachTaskStore(
    response: AgentTaskSnapshotResponse,
    store: TaskStore,
    recoverSnapshot: RecoverTaskSnapshot,
  ): () => void {
    this.#assertSnapshotProject(response);
    const storeState = store.getState();
    if (storeState.projectId !== this.#projectId || storeState.taskId !== response.snapshot.id) {
      throw new Error("Task store identity does not match the Project Runtime snapshot");
    }

    storeState.reconcile(response);
    return this.#attachTaskStore(response.checkpoint, store, recoverSnapshot, response);
  }

  public resumeTaskStore(
    store: TaskStore,
    recoverSnapshot: RecoverTaskSnapshot,
  ): (() => void) | undefined {
    const { checkpoint, projectId, snapshotMetadata } = store.getState();
    if (
      this.#disposed ||
      projectId !== this.#projectId ||
      snapshotMetadata === null ||
      // 离开后订阅可能已经释放；缓存的可写或只读状态都不能代替当前写入权。
      snapshotMetadata.writeAccess !== undefined ||
      checkpoint === null ||
      this.#connectionState !== "connected" ||
      this.#snapshotRecoveryRequired ||
      this.#terminalConnectionError !== undefined ||
      !this.#eventHistory.canReplay(checkpoint, this.#sessionId, this.#latestSequence)
    )
      return undefined;
    // 保留规范化实体，直接回放后台事件；最新进度不再等待整份快照传输和水合。
    return this.#attachTaskStore(checkpoint, store, recoverSnapshot);
  }

  #attachTaskStore(
    checkpoint: EventCheckpoint,
    store: TaskStore,
    recoverSnapshot: RecoverTaskSnapshot,
    response?: AgentTaskSnapshotResponse,
  ): () => void {
    this.#taskUnsubscribe.cancel(store.getState().taskId);
    this.#touch();
    let target = this.#targets.get(store);
    if (target === undefined) {
      target = new TaskEventTarget(
        store,
        recoverSnapshot,
        (recoveredResponse, recoveredTarget) => {
          this.#hydrateRecoveredSnapshot(recoveredResponse, store, recoveredTarget);
        },
        undefined,
        this.#diagnostics,
      );
      this.#targets.set(store, target);
    } else {
      target.addConsumer(recoverSnapshot);
    }
    target.resetForSnapshot();
    target.setConnectionState(
      this.#connectionState === "closed" ? "connecting" : this.#connectionState,
    );
    if (response !== undefined) this.observeSnapshot(response);
    this.#replayEvents(checkpoint, target);

    let attached = true;
    return () => {
      if (!attached) {
        return;
      }
      attached = false;
      const currentTarget = this.#targets.get(store);
      if (currentTarget !== target || currentTarget.removeConsumer(recoverSnapshot) > 0) {
        return;
      }
      currentTarget.dispose();
      this.#targets.delete(store);
      this.#taskUnsubscribe.request(store.getState().taskId);
      this.#touch();
      this.#reevaluateIdleRelease();
    };
  }

  public dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#clearIdleTimer();
    this.#activeTaskRecovery.dispose();
    this.#taskUnsubscribe.dispose();
    this.#stopConnection();
    this.#terminalConnectionError = undefined;
    for (const target of this.#targets.values()) {
      target.dispose();
    }
    this.#targets.clear();
    this.#clearEventHistory();
  }

  public forgetTask(taskId: string): void {
    this.#taskUnsubscribe.cancel(taskId);
    this.#activeTaskRecovery.forgetTask(taskId);
    this.#reevaluateIdleRelease();
  }

  public markAccess(): void {
    this.#touch();
    this.#reevaluateIdleRelease();
  }

  public observeSnapshot(response: AgentTaskSnapshotResponse): void {
    this.#assertSnapshotProject(response);
    this.#activeTaskRecovery.markRecovered(response.snapshot.id);
    this.#snapshotRecoveryRequired = false;
    this.#touch();
    this.#ensureConnection(response.checkpoint);
    for (const target of this.#targets.values()) {
      if (this.#terminalConnectionError !== undefined) {
        target.failConnection(this.#terminalConnectionError);
      } else if (target.sessionId !== response.checkpoint.sessionId) {
        target.requestRecovery();
      } else {
        target.setConnectionState(this.#connectionState);
      }
    }
    this.#reevaluateIdleRelease();
  }

  public reconcileTaskSnapshot(response: AgentTaskSnapshotResponse): void {
    this.#assertSnapshotProject(response);
    const matchingTargets: TaskEventTarget[] = [];
    for (const [store, target] of this.#targets) {
      if (store.getState().taskId !== response.snapshot.id) {
        continue;
      }
      target.reconcileSnapshot(response);
      matchingTargets.push(target);
    }
    this.observeSnapshot(response);
    for (const target of matchingTargets) {
      target.setConnectionState(this.#connectionState);
      this.#replayEvents(response.checkpoint, target);
    }
  }

  #appendEventHistory(event: AgentEvent): void {
    // 有界历史用于补齐 Snapshot 请求期间到达的事件，超出预算后由 Snapshot 恢复兜底。
    this.#eventHistory.append(event);
  }

  #assertSnapshotProject(response: AgentTaskSnapshotResponse): void {
    if (response.snapshot.projectId !== this.#projectId) {
      throw new Error("Snapshot Project does not match the Project Runtime");
    }
  }

  #clearEventHistory(): void {
    this.#eventHistory.reset();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #ensureConnection(checkpoint: EventCheckpoint): void {
    if (this.#disposed) {
      return;
    }
    if (this.#connectionCleanup !== undefined && this.#sessionId === checkpoint.sessionId) {
      return;
    }
    this.#stopConnection();
    this.#terminalConnectionError = undefined;
    this.#sessionId = checkpoint.sessionId;
    this.#latestSequence = checkpoint.sequence;
    this.#eventHistory.reset(checkpoint.sequence);

    // 连接只在 Project Runtime 创建一次，Sidebar 与所有 Task Store 消费同一事件源。
    const subscription = { invalidated: false };
    const cleanup = this.#client.subscribeEvents({
      afterSequence: checkpoint.sequence,
      onConnectionState: (state) => {
        this.#connectionState = state;
        if (state === "reconnecting") {
          this.#snapshotRecoveryRequired = true;
        }
        const visibleState =
          state === "closed" && this.#snapshotRecoveryRequired ? "reconnecting" : state;
        for (const target of this.#targets.values()) {
          target.setConnectionState(visibleState);
        }
        if (state === "reconnecting") {
          this.#requestSnapshotRecovery();
        }
      },
      onError: (error) => {
        (this.#diagnostics.onWarning ?? recordInternalWarning)("event_connection_failed", error, {
          projectId: this.#projectId,
        });
        if (
          error instanceof CodexlyEventError &&
          (error.closeCode === 1008 || error.closeCode === 1002)
        ) {
          // 1008 只说明访问不可用，不能将项目删除误判为全局退出登录。
          this.#terminalConnectionError = error;
          this.#snapshotRecoveryRequired = false;
          this.#activeTaskRecovery.cancelRecovery();
          for (const target of this.#targets.values()) {
            target.failConnection(error);
          }
        }
      },
      onEvent: (event) => {
        this.#latestSequence = event.sequence;
        this.#appendEventHistory(event);
        this.#callbacks.onActivityEvent(this.#projectId, event);
        // 先更新轻量 Activity，再只向同 taskId 的详细 Store 分发，避免重复解析和跨 Task 缓冲。
        for (const [store, target] of this.#targets) {
          if (store.getState().taskId === event.taskId) {
            target.apply(event);
          }
        }
        if (event.type === "turn.completed" && !this.#hasTaskConsumers(event.taskId)) {
          this.#taskUnsubscribe.request(event.taskId);
        }
        this.#reevaluateIdleRelease();
      },
      onResyncRequired: () => {
        subscription.invalidated = true;
        this.#snapshotRecoveryRequired = true;
        this.#stopConnection();
        this.#connectionState = "reconnecting";
        for (const target of this.#targets.values()) {
          target.setConnectionState("reconnecting");
        }
        this.#requestSnapshotRecovery();
      },
      projectId: this.#projectId,
      sessionId: checkpoint.sessionId,
    });
    // 回放可能在订阅返回前同步报告缺口，旧清理函数不能覆盖恢复后建立的新连接。
    if (subscription.invalidated) cleanup();
    else this.#connectionCleanup = cleanup;
  }

  #hasTaskConsumers(taskId: string): boolean {
    for (const store of this.#targets.keys()) {
      if (store.getState().taskId === taskId) {
        return true;
      }
    }
    return false;
  }

  #hydrateRecoveredSnapshot(
    response: AgentTaskSnapshotResponse,
    store: TaskStore,
    target: TaskEventTarget,
  ): void {
    if (this.#targets.get(store) !== target) {
      return;
    }
    this.#assertSnapshotProject(response);
    const storeState = store.getState();
    if (storeState.projectId !== this.#projectId || storeState.taskId !== response.snapshot.id) {
      throw new Error("Task store identity does not match the recovered snapshot");
    }

    storeState.reconcile(response);
    target.resetForSnapshot();
    this.#callbacks.onSnapshot(response);
    this.#replayEvents(response.checkpoint, target);
  }

  #reevaluateIdleRelease(): void {
    this.#clearIdleTimer();
    if (
      this.#disposed ||
      this.#connectionCleanup === undefined ||
      this.#targets.size > 0 ||
      hasActiveProjectTask(this.#callbacks.getTaskActivity(), this.#projectId)
    ) {
      return;
    }
    // 只有无详细消费者、无运行 Task、无待审批且超过空闲期时才释放 Project 连接。
    const remainingIdleMs = this.#idleTimeoutMs - (Date.now() - this.#lastAccessAt);
    if (remainingIdleMs <= 0) {
      this.dispose();
      this.#callbacks.onIdle(this);
      return;
    }
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      this.#reevaluateIdleRelease();
    }, remainingIdleMs);
  }

  #replayEvents(checkpoint: EventCheckpoint, target: TaskEventTarget): void {
    if (this.#terminalConnectionError !== undefined) return;
    if (!this.#eventHistory.canReplay(checkpoint, this.#sessionId, this.#latestSequence)) {
      // Snapshot checkpoint 早于客户端保留窗口时禁止猜测缺失事件，直接请求权威快照。
      target.requestRecovery();
      return;
    }
    this.#eventHistory.forEachAfter(checkpoint.sequence, (event) => {
      if (event.taskId === target.taskId) {
        target.apply(event);
      }
    });
  }

  #requestSnapshotRecovery(): void {
    if (this.#terminalConnectionError !== undefined) return;
    const visibleTaskIds = new Set<string>();
    for (const target of this.#targets.values()) {
      visibleTaskIds.add(target.taskId);
      target.requestRecovery();
    }
    const backgroundTaskIds = getActiveProjectTaskIds(
      this.#callbacks.getTaskActivity(),
      this.#projectId,
    ).filter((taskId) => !visibleTaskIds.has(taskId));
    // 无可见 Store 时仍校准全部活动 Task，避免遗漏的终态让 Sidebar 长期停留在运行态。
    this.#activeTaskRecovery.requestRecovery(backgroundTaskIds);
  }

  #stopConnection(): void {
    const cleanup = this.#connectionCleanup;
    this.#connectionCleanup = undefined;
    try {
      cleanup?.();
    } catch (error) {
      (this.#diagnostics.onWarning ?? recordInternalWarning)(
        "event_connection_cleanup_failed",
        error,
        {
          projectId: this.#projectId,
        },
      );
    }
    this.#connectionState = "closed";
  }

  #touch(): void {
    this.#lastAccessAt = Date.now();
    this.#clearIdleTimer();
  }
}
