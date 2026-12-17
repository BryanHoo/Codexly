import { updateCommandOutputBudget } from "@codexly/frontend-core/command-output-budget";
import type { TaskStoreRuntimeState } from "@codexly/frontend-core/task-store-runtime";
import { createTaskItemKey, retainPendingRequest } from "@codexly/frontend-core";
import type {
  AgentEvent,
  AgentItem,
  AgentTaskSnapshot,
  AgentTaskSettings,
  AgentTurn,
  EventCheckpoint,
  PendingRequest,
} from "@/protocol/index.js";
import type { StoreApi } from "zustand/vanilla";

import { estimateRetainedBytes } from "../../../shared/memory/byte-lru.js";
import { createTaskItemStore, type TaskItemStore } from "./task-item-store.js";

export { createTaskItemStore, RETAINED_COMMAND_OUTPUT_MARKER, type TaskItemStore, type TaskItemStoreState } from "./task-item-store.js";

export {
  MAX_TASK_COMMAND_OUTPUT_BYTES,
  updateCommandOutputBudget,
  type CommandOutputBudgetUpdate,
} from "@codexly/frontend-core/command-output-budget";
export { MAX_RETAINED_TASK_RUNTIME_BYTES, MAX_RETAINED_TERMINAL_REQUESTS, createTaskItemKey, retainPendingRequest } from "@codexly/frontend-core";
export const MAX_RETAINED_TASK_NOTICES = 20;
export const PENDING_COMMAND_LABEL = "__CODEXLY_PENDING_COMMAND__";
export type NormalizedAgentTurn = Omit<AgentTurn, "items">;
export type TaskNotice = Extract<AgentEvent, { type: "task.notice" }>;
export type TaskSnapshotMetadata = Omit<
  AgentTaskSnapshot,
  "pendingRequests" | "turns" | "turnsNextCursor"
>;
export type ReconstructedTaskSnapshot = Omit<AgentTaskSnapshot, "pendingRequests"> &
  Readonly<{ pendingRequests: readonly PendingRequest[] }>;
export type TaskStoreHydrationResponse = Readonly<{
  checkpoint: EventCheckpoint;
  snapshot: ReconstructedTaskSnapshot;
}>;

export type { TaskStoreIdentity } from "@codexly/frontend-core";

export interface TaskStoreState extends TaskStoreRuntimeState<AgentItem, TaskItemStore, PendingRequest, TaskSnapshotMetadata, AgentTaskSettings, AgentEvent> {
  writeAccess: "checking" | "writable" | "external" | "unavailable";
  setWriteAccess: (access: TaskStoreState["writeAccess"]) => void;
}

export type TaskStore = StoreApi<TaskStoreState>;


type NormalizedTaskData = Pick<
  TaskStoreState,
  | "checkpoint"
  | "commandOutputAccessByItemKey"
  | "commandOutputAccessSequence"
  | "commandOutputBytesByItemKey"
  | "commandOutputBytes"
  | "itemKeysByTurnId"
  | "itemStoresByKey"
  | "itemStructureRevision"
  | "notices"
  | "pendingRequestIds"
  | "pendingRequestsById"
  | "retainedBytes"
  | "snapshotMetadata"
  | "turnIds"
  | "turnsNextCursor"
  | "turnsById"
>;

export function normalizeSnapshot(response: TaskStoreHydrationResponse): NormalizedTaskData {
  const { pendingRequests, turns, turnsNextCursor, ...snapshotMetadata } = response.snapshot;
  const turnIds: string[] = [];
  const turnsById: Record<string, NormalizedAgentTurn> = {};
  const itemKeysByTurnId: Record<string, readonly string[]> = {};
  const itemStoresByKey = new Map<string, TaskItemStore>();

  for (const turn of turns) {
    const { items, ...normalizedTurn } = turn;
    turnIds.push(turn.id);
    turnsById[turn.id] = normalizedTurn;
    itemKeysByTurnId[turn.id] = items.map((item) => createTaskItemKey(turn.id, item.id));
    for (const item of items) {
      const itemKey = createTaskItemKey(turn.id, item.id);
      itemStoresByKey.set(itemKey, createTaskItemStore(item));
    }
  }

  let pendingRequestState: Pick<TaskStoreState, "pendingRequestIds" | "pendingRequestsById"> = {
    pendingRequestIds: [],
    pendingRequestsById: {},
  };
  for (const request of pendingRequests) {
    pendingRequestState = retainPendingRequest(pendingRequestState, request);
  }

  const { budget: boundedCommandOutputs } = updateCommandOutputBudget({
    previousBudget: {
      commandOutputAccessByItemKey: new Map<string, number>(),
      commandOutputAccessSequence: 0,
      commandOutputBytes: 0,
      commandOutputBytesByItemKey: new Map<string, number>(),
    },
    sourceItemStoresByKey: itemStoresByKey,
    touchedItemKeys: [...itemStoresByKey.keys()],
  });
  let retainedBytes =
    estimateRetainedBytes(response.checkpoint) +
    estimateRetainedBytes(snapshotMetadata) +
    estimateRetainedBytes(turnsNextCursor);
  for (const turnId of turnIds) {
    retainedBytes += estimateRetainedBytes(turnsById[turnId]);
    for (const itemKey of itemKeysByTurnId[turnId] ?? []) {
      retainedBytes += itemStoresByKey.get(itemKey)?.getRetainedBytes() ?? 0;
    }
  }
  for (const requestId of pendingRequestState.pendingRequestIds) {
    retainedBytes += estimateRetainedBytes(pendingRequestState.pendingRequestsById[requestId]);
  }

  return {
    checkpoint: response.checkpoint,
    ...boundedCommandOutputs,
    itemKeysByTurnId,
    itemStoresByKey,
    itemStructureRevision: 0,
    notices: [],
    ...pendingRequestState,
    retainedBytes,
    snapshotMetadata,
    turnIds,
    turnsNextCursor,
    turnsById,
  };
}
