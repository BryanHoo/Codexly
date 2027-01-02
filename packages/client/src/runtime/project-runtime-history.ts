import type { AgentEvent, AgentTaskSnapshotResponse } from "@codexly/protocol";
import { ProjectEventHistory as SharedProjectEventHistory } from "@codexly/frontend-core";
import { estimateRetainedBytes } from "@codexly/frontend-core/byte-lru";
import type { CodexlyClient } from "../http-client.js";
import type { recordInternalWarning } from "@codexly/frontend-core/application-diagnostics";

export type CodexlyRuntimeClient = Pick<CodexlyClient, "readTask" | "subscribeEvents"> &
  Partial<Pick<CodexlyClient, "connectionId">>;
export type TaskNotifier = Readonly<{
  notify: (projectId: string, event: AgentEvent, taskTitle: string) => void;
  requestPermission: () => Promise<void>;
  dispose?: () => void;
}>;

// 业务状态只依赖 SDK 回执、快照和事件。平台可提供诊断及可见增量的测量入口。
export type RuntimeDiagnostics = Readonly<{
  onWarning?: typeof recordInternalWarning;
  onVisibleDelta?: (event: AgentEvent) => void;
}>;
export { isDeltaEvent } from "@codexly/frontend-core";

export const PROJECT_RUNTIME_IDLE_TIMEOUT_MS = 2 * 60_000;
export const MAX_PROJECT_EVENT_HISTORY_BYTES = 4 * 1_048_576;
export const MAX_PROJECT_EVENT_HISTORY_EVENTS = 2_048;
export const MAX_TASK_TITLES = 2_048;

export type ActivityListener = () => void;
export type RecoverTaskSnapshot = () => Promise<AgentTaskSnapshotResponse | undefined>;

export type ProjectEventRuntimeOptions = RuntimeDiagnostics &
  Required<
    Pick<
      ProjectRuntimeManagerOptions,
      "idleTimeoutMs" | "maxEventHistoryBytes" | "maxEventHistoryEvents"
    >
  >;

export type ProjectRuntimeManagerOptions = RuntimeDiagnostics &
  Readonly<{
    idleTimeoutMs?: number;
    maxEventHistoryBytes?: number;
    maxEventHistoryEvents?: number;
    onQueueChanged?: (projectId: string, taskId: string) => void;
    onSkillsChanged?: (projectId: string) => void;
    onTaskRemoved?: (projectId: string, taskId: string) => void;
    onProjectGitActivity?: (
      projectId: string,
      taskId: string,
      reason: "file_changed" | "turn_completed" | "turn_started",
    ) => void;
    onProjectGitMetadataChanged?: (projectId: string, rootPath: string) => void;
    onTaskTitleChanged?: (projectId: string, taskId: string, title: string) => void;
    onTaskMetadataChanged?: (
      projectId: string,
      taskId: string,
      reason: "assistant_reply_started" | "native_notification" | "turn_completed" | "turn_started",
      updatedAt?: string,
    ) => void;
    taskNotifier?: TaskNotifier;
  }>;

export class ProjectEventHistory extends SharedProjectEventHistory<AgentEvent> {
  public constructor(options: Readonly<{ maxBytes: number; maxEvents: number }>) {
    super({ ...options, estimateBytes: estimateRetainedBytes });
  }
}

export function createProjectTaskKey(projectId: string, taskId: string): string {
  return `${projectId}\u0000${taskId}`;
}

export function createProjectTurnKey(projectId: string, taskId: string, turnId: string): string {
  return `${createProjectTaskKey(projectId, taskId)}\u0000${turnId}`;
}

// 每个 Task Store 独立合并动画帧内 Delta；Project Runtime 只共享传输和协议解析。
