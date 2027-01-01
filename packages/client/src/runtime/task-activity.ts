import { isAsyncQuestionEvent } from "@codexly/frontend-core/async-question-event";
import {
  getActiveTaskStatus,
  type ActiveTaskStatus,
  type TaskActivityFacts,
} from "@codexly/frontend-core/project-task-status";
import {
  isTerminalTaskActivityEvent,
  projectTaskActivitySnapshot,
} from "@codexly/frontend-core/task-activity-sync";
import {
  taskEngine,
  type AgentEngine,
  type AgentEvent,
  type AgentTaskSnapshot,
  type TaskActivitySnapshot,
} from "@codexly/protocol";

export type TaskAttention = TaskActivityFacts["attention"];

export type TaskActivity = Readonly<{
  attention: TaskAttention;
  isAwaitingApproval: boolean;
  isRunning: boolean;
}>;

export type TaskActivityRecord = TaskActivityFacts &
  Readonly<{
    engine?: AgentEngine | undefined;
    projectId: string;
    startedAt?: string;
    taskId: string;
    taskName?: string;
  }>;

export type ActiveTaskActivity = Readonly<{
  id: string;
  projectId: string;
  startedAt?: string;
  status: ActiveTaskStatus;
  title: string;
}>;

export type TaskActivityMap = ReadonlyMap<string, TaskActivityRecord>;

const inactiveTaskActivity: TaskActivity = {
  attention: null,
  isAwaitingApproval: false,
  isRunning: false,
};

function createTaskActivityKey(projectId: string, taskId: string): string {
  return `${projectId}\u0000${taskId}`;
}

function setsAreEqual(
  first: ReadonlySet<string> | undefined,
  second: ReadonlySet<string> | undefined,
): boolean {
  if (first === second) return true;
  if (!first || !second || first.size !== second.size) {
    return false;
  }
  for (const value of first) {
    if (!second.has(value)) {
      return false;
    }
  }
  return true;
}

function replaceTaskActivity(
  activity: TaskActivityMap,
  projectId: string,
  taskId: string,
  nextRecord: TaskActivityRecord,
): TaskActivityMap {
  const key = createTaskActivityKey(projectId, taskId);
  const currentRecord = activity.get(key);
  if (
    currentRecord?.attention === nextRecord.attention &&
    // 引擎元数据晚于活动到达时也要更新；真正无变化时仍复用原 Map。
    currentRecord.engine === nextRecord.engine &&
    currentRecord.isRunning === nextRecord.isRunning &&
    currentRecord.startedAt === nextRecord.startedAt &&
    currentRecord.taskName === nextRecord.taskName &&
    setsAreEqual(currentRecord.pendingInputRequestIds, nextRecord.pendingInputRequestIds) &&
    setsAreEqual(currentRecord.pendingApprovalRequestIds, nextRecord.pendingApprovalRequestIds)
  ) {
    return activity;
  }
  const nextActivity = new Map(activity);
  nextActivity.set(key, nextRecord);
  return nextActivity;
}

export function recordRunningTaskActivity(
  activity: TaskActivityMap,
  projectId: string,
  taskId: string,
): TaskActivityMap {
  const currentRecord = activity.get(createTaskActivityKey(projectId, taskId));
  return replaceTaskActivity(activity, projectId, taskId, {
    attention: currentRecord?.attention === "input" ? "input" : null,
    engine: currentRecord?.engine,
    isRunning: true,
    pendingApprovalRequestIds: currentRecord?.pendingApprovalRequestIds ?? new Set(),
    pendingInputRequestIds: currentRecord?.pendingInputRequestIds,
    projectId,
    ...(currentRecord?.startedAt === undefined
      ? { startedAt: new Date().toISOString() }
      : { startedAt: currentRecord.startedAt }),
    taskId,
    taskName: currentRecord?.taskName ?? taskId,
  });
}

export function recordNativeTaskActivity(
  activity: TaskActivityMap,
  snapshot: TaskActivitySnapshot,
): TaskActivityMap {
  const currentRecord = activity.get(createTaskActivityKey(snapshot.projectId, snapshot.taskId));
  return replaceTaskActivity(activity, snapshot.projectId, snapshot.taskId, {
    ...projectTaskActivitySnapshot(snapshot),
    // 活动快照不猜测引擎，保留完整任务或既有记录已确认的归属。
    engine: currentRecord?.engine,
  });
}

export function listActiveTaskActivities(activity: TaskActivityMap): ActiveTaskActivity[] {
  const activeTasks: ActiveTaskActivity[] = [];
  for (const record of activity.values()) {
    const status = getActiveTaskStatus(record);
    if (status === null) continue;
    activeTasks.push({
      id: record.taskId,
      projectId: record.projectId,
      ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
      status,
      title: record.taskName ?? record.taskId,
    });
  }
  return activeTasks;
}

export function getTaskActivity(
  activity: TaskActivityMap,
  projectId: string,
  taskId: string,
): TaskActivity {
  const record = activity.get(createTaskActivityKey(projectId, taskId));
  return record === undefined
    ? inactiveTaskActivity
    : {
        attention: getActiveTaskStatus(record) === "input" ? "input" : record.attention,
        isAwaitingApproval: record.pendingApprovalRequestIds.size > 0,
        isRunning: record.isRunning,
      };
}

export function clearTaskAttention(
  activity: TaskActivityMap,
  projectId: string,
  taskId: string,
): TaskActivityMap {
  const record = activity.get(createTaskActivityKey(projectId, taskId));
  if (
    record?.attention === undefined ||
    record.attention === null ||
    record.attention === "input"
  ) {
    return activity;
  }
  return replaceTaskActivity(activity, projectId, taskId, { ...record, attention: null });
}

export function hasActiveProjectTask(activity: TaskActivityMap, projectId: string): boolean {
  for (const record of activity.values()) {
    if (record.projectId === projectId && getActiveTaskStatus(record) !== null) {
      return true;
    }
  }
  return false;
}

export function getActiveProjectTaskIds(activity: TaskActivityMap, projectId: string): string[] {
  const taskIds: string[] = [];
  for (const record of activity.values()) {
    if (record.projectId === projectId && getActiveTaskStatus(record) !== null) {
      taskIds.push(record.taskId);
    }
  }
  return taskIds;
}

export function removeTaskActivity(
  activity: TaskActivityMap,
  projectId: string,
  taskId: string,
): TaskActivityMap {
  const key = createTaskActivityKey(projectId, taskId);
  if (!activity.has(key)) {
    return activity;
  }
  const nextActivity = new Map(activity);
  nextActivity.delete(key);
  return nextActivity;
}

export function recordTaskActivitySnapshot(
  activity: TaskActivityMap,
  snapshot: AgentTaskSnapshot,
  isViewed = false,
): TaskActivityMap {
  const currentRecord = activity.get(createTaskActivityKey(snapshot.projectId, snapshot.id));
  const pendingApprovalRequestIds = new Set<string>();
  let pendingInputRequestIds: Set<string> | undefined;
  // 与宿主通知一致，user_input 单独等待回答，ACP 工具授权等其他请求都需要审批。
  for (const request of snapshot.pendingRequests) {
    if (request.type === "user_input") {
      (pendingInputRequestIds ??= new Set()).add(request.requestId);
    } else {
      pendingApprovalRequestIds.add(request.requestId);
    }
  }
  const runningTurn = snapshot.turns.findLast((turn) => turn.status === "running");
  let attention: TaskAttention = null;
  if (currentRecord?.attention === "input" && snapshot.status === "running") {
    // 助手的异步问题独立于 pendingRequests，由活动摘要确认回答或关闭。
    attention = "input";
  } else if (!isViewed && pendingApprovalRequestIds.size > 0) {
    attention = "approval";
  } else if (
    !isViewed &&
    snapshot.status !== "running" &&
    !pendingInputRequestIds &&
    (currentRecord?.attention === "completed" || currentRecord?.attention === "failed")
  ) {
    attention = currentRecord.attention;
  }
  return replaceTaskActivity(activity, snapshot.projectId, snapshot.id, {
    attention,
    // 只有完整任务快照缺少引擎时，才按旧任务兼容规则回退为 Codex。
    engine: taskEngine(snapshot),
    isRunning: snapshot.status === "running",
    pendingApprovalRequestIds,
    pendingInputRequestIds,
    projectId: snapshot.projectId,
    ...(typeof runningTurn?.startedAt !== "string"
      ? currentRecord?.startedAt === undefined
        ? {}
        : { startedAt: currentRecord.startedAt }
      : { startedAt: runningTurn.startedAt }),
    taskId: snapshot.id,
    taskName: snapshot.title,
  });
}

export function reduceTaskActivityEvent(
  activity: TaskActivityMap,
  projectId: string,
  event: AgentEvent,
  isViewed = false,
): TaskActivityMap {
  const key = createTaskActivityKey(projectId, event.taskId);
  const currentRecord: TaskActivityRecord = activity.get(key) ?? {
    attention: null,
    isRunning: false,
    pendingApprovalRequestIds: new Set<string>(),
    projectId,
    taskId: event.taskId,
    taskName: event.taskId,
  };
  let attention = currentRecord.attention;
  let isRunning = currentRecord.isRunning;
  let pendingApprovalRequestIds = currentRecord.pendingApprovalRequestIds;
  let pendingInputRequestIds = currentRecord.pendingInputRequestIds;

  switch (event.type) {
    case "item.completed":
      if (!isAsyncQuestionEvent(event)) return activity;
      // 待回答是尚未处理的事实，进入任务或后续运行事件不能把它当作已读提醒清除。
      attention = "input";
      isRunning = true;
      break;
    case "task.metadata_changed":
      // 运行中分组使用独立活动记录；标题事件必须同步更新，不能等待下一次快照。
      return event.payload.title === undefined
        ? activity
        : replaceTaskActivity(activity, projectId, event.taskId, {
            ...currentRecord,
            taskName: event.payload.title,
          });
    case "turn.started":
      attention = null;
      isRunning = true;
      break;
    case "task.status_updated":
    case "turn.completed":
    case "provider.error": {
      if (event.type === "task.status_updated" && event.payload.status === "running") {
        isRunning = true;
        if (attention !== "input") attention = null;
        break;
      }
      // 与已读水位复用终态判定。只对活跃任务用 idle 补齐缺失的结束事件，避免覆盖失败或取消。
      if (!isTerminalTaskActivityEvent(event, currentRecord)) return activity;
      const status =
        event.type === "turn.completed"
          ? event.payload.turn.status
          : event.type === "task.status_updated"
            ? event.payload.status
            : "failed";
      const cancelled =
        event.type === "turn.completed" && event.payload.turn.stopReason === "cancelled";
      attention =
        isViewed || cancelled
          ? null
          : status === "failed" || status === "interrupted"
            ? "failed"
            : "completed";
      isRunning = false;
      pendingApprovalRequestIds = new Set();
      pendingInputRequestIds = undefined;
      break;
    }
    case "pending_request.created": {
      const request = event.payload.request;
      if (request.type === "user_input") {
        // 同步输入和助手异步问题各自结算。普通请求结束不能清掉仍需回答的问题。
        pendingInputRequestIds = new Set(pendingInputRequestIds).add(request.requestId);
        if (attention === "completed" || attention === "failed") attention = null;
      } else {
        if (attention !== "input") attention = isViewed ? null : "approval";
        pendingApprovalRequestIds = new Set(pendingApprovalRequestIds).add(request.requestId);
      }
      break;
    }
    case "pending_request.resolved":
    case "pending_request.expired": {
      const { requestId } = event.payload.request;
      if (pendingInputRequestIds?.has(requestId)) {
        const remaining = new Set(pendingInputRequestIds);
        remaining.delete(requestId);
        pendingInputRequestIds = remaining.size ? remaining : undefined;
      } else if (pendingApprovalRequestIds.has(requestId)) {
        const remainingApprovalRequestIds = new Set(pendingApprovalRequestIds);
        remainingApprovalRequestIds.delete(requestId);
        pendingApprovalRequestIds = remainingApprovalRequestIds;
        if (remainingApprovalRequestIds.size === 0 && attention === "approval") {
          attention = null;
        }
      }
      break;
    }
    default:
      return activity;
  }

  return replaceTaskActivity(activity, projectId, event.taskId, {
    attention,
    // 事件不含完整任务，保留已知引擎；首次只有事件时维持未知，不从 provider 猜测。
    engine: currentRecord.engine,
    isRunning,
    pendingApprovalRequestIds,
    pendingInputRequestIds,
    projectId,
    ...(event.type === "turn.started"
      ? typeof event.payload.turn.startedAt === "string"
        ? { startedAt: event.payload.turn.startedAt }
        : {}
      : currentRecord.startedAt === undefined
        ? {}
        : { startedAt: currentRecord.startedAt }),
    taskId: event.taskId,
    ...(currentRecord.taskName === undefined ? {} : { taskName: currentRecord.taskName }),
  });
}
