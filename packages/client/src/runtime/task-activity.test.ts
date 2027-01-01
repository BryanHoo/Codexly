import { getProjectTaskStatuses } from "@codexly/frontend-core/project-task-status";
import { getSidebarActiveTasks } from "@codexly/frontend-core/sidebar-task-shortcuts";
import { identity, response, timestamp } from "@codexly/frontend-core/testing/task-fixture";
import type { AgentEvent, PendingRequest } from "@codexly/protocol";
import { expect, test } from "vitest";
import {
  clearTaskAttention,
  getActiveProjectTaskIds,
  getTaskActivity,
  hasActiveProjectTask,
  listActiveTaskActivities,
  recordTaskActivitySnapshot,
  reduceTaskActivityEvent,
  type TaskActivityMap,
} from "./task-activity.js";

const { projectId, taskId } = identity;
const envelope = {
  version: 2,
  provider: "codex",
  sessionId: "session",
  taskId,
  turnId: "turn",
  itemId: "tool",
  timestamp,
} as const;
const request = {
  ...identity,
  turnId: "turn",
  itemId: "tool",
  createdAt: timestamp,
  expiresAt: null,
};
const approval = {
  ...request,
  type: "tool_approval",
  requestId: "a",
  status: "pending",
  availableDecisions: ["allow", "deny"],
  toolName: "shell",
  input: {},
  reason: null,
} satisfies PendingRequest;
const input = {
  ...request,
  type: "user_input",
  requestId: "q",
  status: "pending",
  questions: [
    {
      type: "short_text",
      id: "q",
      header: "范围",
      prompt: "哪些文件？",
      isSecret: false,
      isOther: true,
      options: [],
    },
  ],
} satisfies PendingRequest;

function activeStatus(activity: TaskActivityMap) {
  const shortcuts = getSidebarActiveTasks(activity, new Set([projectId]));
  const status = shortcuts.tasks[0]?.status;
  expect(listActiveTaskActivities(activity).map((task) => task.status)).toEqual(
    status ? [status] : [],
  );
  expect(getProjectTaskStatuses(activity).get(projectId)).toBe(status);
  expect(hasActiveProjectTask(activity, projectId)).toBe(status !== undefined);
  expect(getActiveProjectTaskIds(activity, projectId)).toEqual(status ? [taskId] : []);
  return status;
}

test("ACP 工具审批优先于输入，查看、逐项解决和过期后各入口保持一致", () => {
  let activity = recordTaskActivitySnapshot(new Map(), {
    ...response().snapshot,
    status: "idle",
    pendingRequests: [input, { ...input, requestId: "other" }],
  });
  expect(activeStatus(activity)).toBe("input");
  activity = reduceTaskActivityEvent(activity, projectId, {
    ...envelope,
    sequence: 1,
    type: "pending_request.created",
    payload: { request: approval },
  });
  activity = clearTaskAttention(activity, projectId, taskId);
  expect(activeStatus(activity)).toBe("approval");
  expect(getTaskActivity(activity, projectId, taskId).isAwaitingApproval).toBe(true);
  activity = reduceTaskActivityEvent(activity, projectId, {
    ...envelope,
    sequence: 2,
    type: "pending_request.resolved",
    payload: { request: { ...approval, status: "resolved" } },
  });
  activity = reduceTaskActivityEvent(activity, projectId, {
    ...envelope,
    sequence: 3,
    type: "pending_request.expired",
    payload: { request: { ...input, status: "expired" } },
  });
  expect(activeStatus(activity)).toBe("input");
  expect(getTaskActivity(activity, projectId, taskId).attention).toBe("input");
  activity = reduceTaskActivityEvent(activity, projectId, {
    ...envelope,
    sequence: 4,
    type: "pending_request.resolved",
    payload: { request: { ...input, requestId: "other", status: "resolved" } },
  });
  expect(activeStatus(activity)).toBeUndefined();
});

test("普通输入结束不清除仍待回答的异步问题", () => {
  let activity = reduceTaskActivityEvent(new Map(), projectId, {
    ...envelope,
    sequence: 1,
    type: "item.completed",
    payload: {
      item: {
        id: "async",
        type: "message",
        role: "assistant",
        text: "范围",
        questions: [{ title: "范围", options: [] }],
      },
    },
  });
  activity = reduceTaskActivityEvent(
    activity,
    projectId,
    {
      ...envelope,
      sequence: 2,
      type: "pending_request.created",
      payload: { request: input },
    },
    true,
  );
  activity = reduceTaskActivityEvent(activity, projectId, {
    ...envelope,
    sequence: 3,
    type: "pending_request.resolved",
    payload: { request: { ...input, status: "resolved" } },
  });
  expect(activeStatus(activity)).toBe("input");
});

test.each(["idle", "failed"] as const)("任务 %s 补齐遗漏终态，清除等待且不重复提醒", (status) => {
  const snapshot = { ...response().snapshot, pendingRequests: [approval, input] };
  const waiting = recordTaskActivitySnapshot(new Map(), snapshot);
  expect(activeStatus(waiting)).toBe("approval");
  expect(recordTaskActivitySnapshot(waiting, snapshot)).toBe(waiting);
  const event: AgentEvent = {
    ...envelope,
    sequence: 1,
    type: "task.status_updated",
    payload: { status },
  };
  const finished = reduceTaskActivityEvent(waiting, projectId, event);
  expect(getTaskActivity(finished, projectId, taskId)).toEqual({
    isRunning: false,
    isAwaitingApproval: false,
    attention: status === "idle" ? "completed" : "failed",
  });
  expect(
    reduceTaskActivityEvent(finished, projectId, {
      ...event,
      sequence: 2,
      payload: { status: "idle" },
    }),
  ).toBe(finished);
  expect(
    getTaskActivity(reduceTaskActivityEvent(waiting, projectId, event, true), projectId, taskId)
      .attention,
  ).toBeNull();
});
