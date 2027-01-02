import { projectRouteId } from "@codexly/frontend-core/split-task-navigation";
import { createTaskViewState } from "@codexly/frontend-core/task-view-state";
import { markTaskNotificationsRead } from "@codexly/frontend-core/task-notification-read";
import type { AgentTask, AgentTaskSnapshotResponse, EventCheckpoint } from "@codexly/protocol";
import type { TaskNotifier, RuntimeDiagnostics } from "./project-runtime-history.js";
import { recordInternalWarning } from "@codexly/frontend-core/application-diagnostics";
import type { CodexlyRuntimeClient } from "./project-runtime-history.js";
import {
  clearTaskAttention,
  getTaskActivity,
  recordRunningTaskActivity,
  recordNativeTaskActivity,
  recordTaskActivitySnapshot,
  reduceTaskActivityEvent,
  removeTaskActivity,
  type TaskActivityMap,
} from "./task-activity.js";
import type { TaskStore } from "./task-store.js";
import {
  MAX_PROJECT_EVENT_HISTORY_BYTES,
  MAX_PROJECT_EVENT_HISTORY_EVENTS,
  MAX_TASK_TITLES,
  PROJECT_RUNTIME_IDLE_TIMEOUT_MS,
  createProjectTaskKey,
  createProjectTurnKey,
  type ActivityListener,
  type ProjectRuntimeManagerOptions as ManagerOptions,
  type RecoverTaskSnapshot,
} from "./project-runtime-history.js";
import { ProjectEventRuntime } from "./project-runtime-events.js";
import {
  isTerminalTaskActivityEvent,
  reconcileActivitySnapshots,
  TaskActivityReadState,
} from "@codexly/frontend-core/task-activity-sync";
import type { TaskActivitySnapshot as ActivitySnapshot } from "@codexly/protocol";

export class ProjectRuntimeManager {
  readonly #taskActivityRead = new TaskActivityReadState();
  readonly #synchronizedActivityVersions = new Map<string, number | undefined>();
  public onTaskActivityViewed:
    ((projectId: string, taskId: string, version: number) => void) | undefined;
  readonly #activityListeners = new Set<ActivityListener>();
  readonly #idleTimeoutMs: number;
  readonly #maxEventHistoryBytes: number;
  readonly #maxEventHistoryEvents: number;
  readonly #onProjectGitActivity: NonNullable<ManagerOptions["onProjectGitActivity"]>;
  readonly #onProjectGitMetadataChanged: NonNullable<ManagerOptions["onProjectGitMetadataChanged"]>;
  readonly #onQueueChanged: NonNullable<ManagerOptions["onQueueChanged"]>;
  readonly #onSkillsChanged: NonNullable<ManagerOptions["onSkillsChanged"]>;
  readonly #onTaskRemoved: NonNullable<ManagerOptions["onTaskRemoved"]>;
  readonly #onTaskTitleChanged: NonNullable<ManagerOptions["onTaskTitleChanged"]>;
  readonly #onTaskMetadataChanged: NonNullable<ManagerOptions["onTaskMetadataChanged"]>;
  readonly #projects = new Map<string, ProjectEventRuntime>();
  readonly #taskNotifier: TaskNotifier | undefined;
  readonly #diagnostics: RuntimeDiagnostics;
  readonly #warn: typeof recordInternalWarning;
  #taskActivity: TaskActivityMap = new Map();
  readonly #taskActivityCheckpoints = new Map<string, EventCheckpoint>();
  readonly #taskTitles = new Map<string, string>();
  readonly #titleRefreshedRunningTurns = new Set<string>();
  readonly #taskViews = createTaskViewState((projectId, taskId) => {
    this.#markTaskRead(projectId, taskId);
  });

  public readonly client: CodexlyRuntimeClient;

  public constructor(client: CodexlyRuntimeClient, options: ManagerOptions = {}) {
    this.client = client;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? PROJECT_RUNTIME_IDLE_TIMEOUT_MS;
    this.#maxEventHistoryBytes = options.maxEventHistoryBytes ?? MAX_PROJECT_EVENT_HISTORY_BYTES;
    this.#maxEventHistoryEvents = options.maxEventHistoryEvents ?? MAX_PROJECT_EVENT_HISTORY_EVENTS;
    this.#onProjectGitActivity = options.onProjectGitActivity ?? (() => undefined);
    this.#onProjectGitMetadataChanged = options.onProjectGitMetadataChanged ?? (() => undefined);
    this.#onQueueChanged = options.onQueueChanged ?? (() => undefined);
    this.#onSkillsChanged = options.onSkillsChanged ?? (() => undefined);
    this.#onTaskRemoved = options.onTaskRemoved ?? (() => undefined);
    this.#onTaskTitleChanged = options.onTaskTitleChanged ?? (() => undefined);
    this.#onTaskMetadataChanged = options.onTaskMetadataChanged ?? (() => undefined);
    this.#taskNotifier = options.taskNotifier;
    this.#diagnostics = options;
    this.#warn = options.onWarning ?? recordInternalWarning;
    if (!Number.isSafeInteger(this.#idleTimeoutMs) || this.#idleTimeoutMs < 0) {
      throw new RangeError("Project Runtime idleTimeoutMs must be non-negative");
    }
    if (!Number.isSafeInteger(this.#maxEventHistoryBytes) || this.#maxEventHistoryBytes < 0) {
      throw new RangeError("Project Runtime maxEventHistoryBytes must be non-negative");
    }
    if (!Number.isSafeInteger(this.#maxEventHistoryEvents) || this.#maxEventHistoryEvents < 0) {
      throw new RangeError("Project Runtime maxEventHistoryEvents must be non-negative");
    }
  }

  public attachTaskStore(
    response: AgentTaskSnapshotResponse,
    store: TaskStore,
    recoverSnapshot: RecoverTaskSnapshot,
  ): () => void {
    this.#rememberTaskTitle(response.snapshot);
    this.#recordSnapshotActivity(response);
    return this.#getProject(response.snapshot.projectId).attachTaskStore(
      response,
      store,
      recoverSnapshot,
    );
  }

  public resumeTaskStore(
    store: TaskStore,
    recoverSnapshot: RecoverTaskSnapshot,
  ): (() => void) | undefined {
    // 只复用仍存活的项目连接；冷启动和已释放的项目继续读取权威快照。
    return this.#projects.get(store.getState().projectId)?.resumeTaskStore(store, recoverSnapshot);
  }

  public dispose(): void {
    this.#taskViews.dispose();
    for (const project of this.#projects.values()) {
      project.dispose();
    }
    this.#projects.clear();
    this.#activityListeners.clear();
    this.#synchronizedActivityVersions.clear();
    this.#taskActivityCheckpoints.clear();
    this.#taskActivityRead.clear();
    this.#taskTitles.clear();
    this.#titleRefreshedRunningTurns.clear();
  }

  public forgetTask(projectId: string, taskId: string): void {
    this.#taskViews.forget(projectId, taskId);
    this.#synchronizedActivityVersions.delete(createProjectTaskKey(projectId, taskId));
    this.#updateTaskActivity(removeTaskActivity(this.#taskActivity, projectId, taskId));
    this.#taskActivityCheckpoints.delete(createProjectTaskKey(projectId, taskId));
    this.#taskActivityRead.delete(createProjectTaskKey(projectId, taskId));
    this.#taskTitles.delete(createProjectTaskKey(projectId, taskId));
    this.#projects.get(projectId)?.forgetTask(taskId);
  }

  public forgetProject(projectId: string): void {
    const project = this.#projects.get(projectId);
    project?.dispose();
    this.#projects.delete(projectId);

    let nextActivity = this.#taskActivity;
    for (const record of this.#taskActivity.values()) {
      if (record.projectId === projectId) {
        nextActivity = removeTaskActivity(nextActivity, projectId, record.taskId);
      }
    }
    this.#updateTaskActivity(nextActivity);

    const projectKeyPrefix = `${projectId}\u0000`;
    for (const key of this.#synchronizedActivityVersions.keys()) {
      if (key.startsWith(projectKeyPrefix)) this.#synchronizedActivityVersions.delete(key);
    }
    for (const key of this.#taskActivityCheckpoints.keys()) {
      if (key.startsWith(projectKeyPrefix)) {
        this.#taskActivityCheckpoints.delete(key);
        this.#taskActivityRead.delete(key);
      }
    }
    for (const key of this.#taskTitles.keys()) {
      if (key.startsWith(projectKeyPrefix)) {
        this.#taskTitles.delete(key);
      }
    }
    for (const key of this.#titleRefreshedRunningTurns) {
      if (key.startsWith(projectKeyPrefix)) {
        this.#titleRefreshedRunningTurns.delete(key);
      }
    }
    this.#taskViews.forget(projectId);
  }

  public reconcileTaskActivities(
    tasks: readonly ActivitySnapshot[],
    baseline: TaskActivityMap,
  ): void {
    const next = reconcileActivitySnapshots(
      this.#taskActivity,
      baseline,
      tasks,
      this.#synchronizedActivityVersions,
      (task, previous) => {
        const key = createProjectTaskKey(task.projectId, task.taskId);
        // 全局摘要是本次读取的权威状态，回答/关闭不一定产生新事件；不能用正文水位拒绝它。
        // 在途响应的竞态由共享合并器的 baseline 保护，详情快照的水位则只进不退。
        const checkpoint = task.checkpoint;
        const current = this.#taskActivityCheckpoints.get(key);
        if (
          checkpoint &&
          (current?.sessionId !== checkpoint.sessionId || current.sequence < checkpoint.sequence)
        ) {
          this.#taskActivityCheckpoints.set(key, checkpoint);
        }
        this.#rememberTaskTitle({
          id: task.taskId,
          projectId: task.projectId,
          title: task.taskName,
        });
        // 切走后可能只收到全局活动摘要，已确认的标题也要同步到项目列表。
        if (
          task.taskName !== previous?.taskName &&
          task.taskName !== task.taskId &&
          task.taskName !== "新聊天"
        ) {
          this.#onTaskTitleChanged(task.projectId, task.taskId, task.taskName);
        }
        const singleton: TaskActivityMap =
          previous === undefined ? new Map() : new Map([[key, previous]]);
        const updated = recordNativeTaskActivity(singleton, task);
        const terminal = task.status === "completed" || task.status === "failed";
        const visible = this.#isTaskViewed(task.projectId, task.taskId);
        // 先对照终态水位确认已读，随后用摘要携带的身份向宿主确认同一条记录。
        const viewed = terminal
          ? this.#taskActivityRead.observe(key, checkpoint, visible, task.version)
          : visible;
        if (viewed && terminal && task.version !== undefined)
          this.onTaskActivityViewed?.(task.projectId, task.taskId, task.version);
        const result = viewed ? clearTaskAttention(updated, task.projectId, task.taskId) : updated;
        const record = result.get(key);
        if (record === undefined) throw new Error("Activity snapshot identity is missing");
        return record;
      },
    );
    // 可见窗口可能在活动读取期间改变；合并后统一确认全部可见任务，覆盖迟到快照。
    this.#updateTaskActivity(next);
    this.#taskViews.readVisible();
  }

  public getTaskActivity(): TaskActivityMap {
    return this.#taskActivity;
  }

  public markTaskRunning(projectId: string, taskId: string): void {
    this.#updateTaskActivity(recordRunningTaskActivity(this.#taskActivity, projectId, taskId));
    this.#onProjectGitActivity(projectId, taskId, "turn_started");
    this.#projects.get(projectId)?.markAccess();
  }

  public observeSnapshot(response: AgentTaskSnapshotResponse): void {
    this.#rememberTaskTitle(response.snapshot);
    this.#recordSnapshotActivity(response);
    this.#getProject(response.snapshot.projectId).observeSnapshot(response);
  }

  public requestNotificationPermission(): Promise<void> {
    if (!this.#taskNotifier) return Promise.resolve();
    return this.#taskNotifier.requestPermission().catch((error: unknown) => {
      this.#warn("notification_permission_failed", error);
    });
  }

  public reconcileTaskSnapshot(response: AgentTaskSnapshotResponse): void {
    this.#rememberTaskTitle(response.snapshot);
    this.#recordSnapshotActivity(response);
    this.#getProject(response.snapshot.projectId).reconcileTaskSnapshot(response);
  }

  public async refreshTaskSnapshot(
    projectId: string,
    taskId: string,
  ): Promise<AgentTaskSnapshotResponse> {
    const response = await this.client.readTask(projectId, taskId, { summary: true });
    this.reconcileTaskSnapshot(response);
    return response;
  }

  public rememberTaskTitles(tasks: readonly Pick<AgentTask, "id" | "projectId" | "title">[]): void {
    for (const task of tasks) {
      this.#rememberTaskTitle(task);
    }
  }

  public viewTask(projectId: string, taskId?: string): void {
    this.#taskViews.view(projectId, taskId);
    this.#projects.get(projectId)?.markAccess();
  }

  public observeVisibleTask(projectId: string, taskId: string): () => void {
    return this.#taskViews.observe(projectId, taskId);
  }

  #markTaskRead(projectId: string, taskId: string): void {
    // 查看任务时回收对应系统通知，侧栏活动状态仍按原有流程确认。
    markTaskNotificationsRead(projectRouteId(projectId, this.client.connectionId), taskId);
    const version = this.#synchronizedActivityVersions.get(createProjectTaskKey(projectId, taskId));
    const attention = getTaskActivity(this.#taskActivity, projectId, taskId).attention;
    this.#taskActivityRead.markRead(createProjectTaskKey(projectId, taskId));
    if (version !== undefined && (attention === "completed" || attention === "failed"))
      this.onTaskActivityViewed?.(projectId, taskId, version);
    this.#updateTaskActivity(clearTaskAttention(this.#taskActivity, projectId, taskId));
  }

  public subscribeTaskActivity(listener: ActivityListener): () => void {
    this.#activityListeners.add(listener);
    return () => {
      this.#activityListeners.delete(listener);
    };
  }

  #getProject(projectId: string): ProjectEventRuntime {
    let project = this.#projects.get(projectId);
    if (project !== undefined) {
      return project;
    }
    project = new ProjectEventRuntime(
      projectId,
      this.client,
      {
        getTaskActivity: () => this.#taskActivity,
        onActivityEvent: (eventProjectId, event) => {
          if (event.type === "project.git_metadata_changed") {
            // Project 级失效不进入 Task 通知和活动状态归约。
            this.#onProjectGitMetadataChanged(eventProjectId, event.payload.rootPath);
            return;
          }
          if (event.type === "skills.changed") {
            this.#onSkillsChanged(eventProjectId);
          } else if (event.type === "queue.changed") {
            this.#onQueueChanged(eventProjectId, event.taskId);
          } else if (event.type === "task.metadata_changed") {
            if (event.payload.title !== undefined) {
              this.#rememberTaskTitle({
                projectId: eventProjectId,
                id: event.taskId,
                title: event.payload.title,
              });
              this.#onTaskTitleChanged(eventProjectId, event.taskId, event.payload.title);
            } else {
              this.#onTaskMetadataChanged(eventProjectId, event.taskId, "native_notification");
            }
          } else if (event.type === "task.removed") {
            this.#onTaskRemoved(eventProjectId, event.taskId);
            this.forgetTask(eventProjectId, event.taskId);
          } else if (event.type === "turn.started") {
            this.#onProjectGitActivity(eventProjectId, event.taskId, "turn_started");
            this.#onTaskMetadataChanged(
              eventProjectId,
              event.taskId,
              "turn_started",
              event.timestamp,
            );
          } else if (
            event.type === "item.completed" &&
            event.payload.item.type === "file_change" &&
            event.payload.item.status === "completed"
          ) {
            // 文件 Item 是高价值失效信号，避免等待下一个周期才更新 Inspector。
            this.#onProjectGitActivity(eventProjectId, event.taskId, "file_changed");
          }
          if (event.type === "message.delta") {
            const turnKey = createProjectTurnKey(eventProjectId, event.taskId, event.turnId);
            if (!this.#titleRefreshedRunningTurns.has(turnKey)) {
              // 首个 Assistant Delta 出现时刷新一次，避免流式 Token 持续触发 HTTP 请求。
              this.#titleRefreshedRunningTurns.add(turnKey);
              if (this.#titleRefreshedRunningTurns.size > MAX_TASK_TITLES) {
                const oldestTurnKey = this.#titleRefreshedRunningTurns.values().next().value;
                if (oldestTurnKey !== undefined) {
                  this.#titleRefreshedRunningTurns.delete(oldestTurnKey);
                }
              }
              this.#onTaskMetadataChanged(eventProjectId, event.taskId, "assistant_reply_started");
            }
          }
          if (event.type === "turn.completed") {
            const turnKey = createProjectTurnKey(eventProjectId, event.taskId, event.turnId);
            this.#titleRefreshedRunningTurns.delete(turnKey);
            this.#onProjectGitActivity(eventProjectId, event.taskId, "turn_completed");
            // 标题由 Provider 在 Turn 结束时生成，后台 Task 也必须通知列表读取最新元数据。
            this.#onTaskMetadataChanged(eventProjectId, event.taskId, "turn_completed");
          }
          const visible = this.#isTaskViewed(eventProjectId, event.taskId);
          if (event.notification) {
            try {
              this.#taskNotifier?.notify(
                projectRouteId(eventProjectId, this.client.connectionId),
                event,
                this.#taskTitles.get(createProjectTaskKey(eventProjectId, event.taskId)) ?? "Task",
              );
            } catch (error) {
              this.#warn("task_notification_failed", error, {
                projectId: eventProjectId,
                taskId: event.taskId,
              });
            }
            // 只对实际签发的提醒回收系统通知。过期的旧请求不能误清同任务的新提醒。
            if (
              visible &&
              event.notification.kind !== "resolved" &&
              event.notification.kind !== "dismiss"
            )
              markTaskNotificationsRead(
                projectRouteId(eventProjectId, this.client.connectionId),
                event.taskId,
              );
          }
          let viewed = visible;
          if (event.type !== "task.removed") {
            const key = createProjectTaskKey(eventProjectId, event.taskId);
            const checkpoint = { sequence: event.sequence, sessionId: event.sessionId };
            // 正文水位用于阻止旧详情回滚；终态单独登记，后续元数据事件不会覆盖其已读身份。
            this.#taskActivityCheckpoints.set(key, checkpoint);
            if (
              isTerminalTaskActivityEvent(
                event,
                event.type === "task.status_updated" ? this.#taskActivity.get(key) : undefined,
              )
            ) {
              viewed = this.#taskActivityRead.observe(key, checkpoint, visible);
            }
          }
          this.#updateTaskActivity(
            reduceTaskActivityEvent(this.#taskActivity, eventProjectId, event, viewed),
          );
        },
        onIdle: (idleProject) => {
          if (this.#projects.get(projectId) === idleProject) {
            this.#projects.delete(projectId);
          }
        },
        onSnapshot: (response) => {
          this.observeSnapshot(response);
        },
      },
      {
        ...this.#diagnostics,
        idleTimeoutMs: this.#idleTimeoutMs,
        maxEventHistoryBytes: this.#maxEventHistoryBytes,
        maxEventHistoryEvents: this.#maxEventHistoryEvents,
      },
    );
    this.#projects.set(projectId, project);
    return project;
  }

  #updateTaskActivity(nextActivity: TaskActivityMap): void {
    if (nextActivity === this.#taskActivity) {
      return;
    }
    this.#taskActivity = nextActivity;
    for (const listener of this.#activityListeners) {
      listener();
    }
  }

  #isTaskViewed(projectId: string, taskId: string): boolean {
    return this.#taskViews.isViewed(projectId, taskId);
  }

  #recordSnapshotActivity(response: AgentTaskSnapshotResponse): void {
    const { checkpoint, snapshot } = response;
    const taskKey = createProjectTaskKey(snapshot.projectId, snapshot.id);
    const currentCheckpoint = this.#taskActivityCheckpoints.get(taskKey);
    if (
      currentCheckpoint?.sessionId === checkpoint.sessionId &&
      currentCheckpoint.sequence > checkpoint.sequence
    ) {
      // 同一 Session 的旧 Snapshot 只能补详细 Store，不能覆盖已由较新事件确认的 Activity。
      return;
    }
    this.#taskActivityCheckpoints.set(taskKey, checkpoint);
    const wasRunning = getTaskActivity(
      this.#taskActivity,
      snapshot.projectId,
      snapshot.id,
    ).isRunning;
    const isRunning = snapshot.status === "running";
    if (isRunning !== wasRunning) {
      this.#onProjectGitActivity(
        snapshot.projectId,
        snapshot.id,
        isRunning ? "turn_started" : "turn_completed",
      );
    }
    this.#updateTaskActivity(
      recordTaskActivitySnapshot(
        this.#taskActivity,
        snapshot,
        this.#isTaskViewed(snapshot.projectId, snapshot.id),
      ),
    );
  }

  #rememberTaskTitle(task: Pick<AgentTask, "id" | "projectId" | "title">): void {
    const key = createProjectTaskKey(task.projectId, task.id);
    this.#taskTitles.delete(key);
    this.#taskTitles.set(key, task.title);
    if (this.#taskTitles.size > MAX_TASK_TITLES) {
      const oldestKey = this.#taskTitles.keys().next().value;
      if (oldestKey !== undefined) {
        this.#taskTitles.delete(oldestKey);
      }
    }
  }
}
