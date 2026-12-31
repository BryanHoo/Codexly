import type { AgentEvent, AgentTaskSnapshotResponse } from "@codexly/protocol";
import { expect, test, vi } from "vitest";
import { createProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import { getTaskActivity } from "@codexly/client/runtime/task-activity";
import type { CodexlyRuntimeClient } from "../../projects/project-queries.js";

test("publishes a generated title received through activity sync after switching tasks", () => {
  const readTask = vi.fn();
  const onTaskTitleChanged = vi.fn();
  const runtime = createProjectRuntimeManager({ readTask } as unknown as CodexlyRuntimeClient, {
    onTaskTitleChanged,
  });
  const task = {
    projectId: "p",
    taskId: "background",
    taskName: "新聊天",
    status: "running" as const,
    requiresApproval: false,
  };
  try {
    runtime.viewTask(task.projectId, task.taskId);
    runtime.reconcileTaskActivities([task], runtime.getTaskActivity());
    runtime.viewTask("other-project", "other-task");
    const titled = { ...task, taskName: "后台生成的标题" };
    runtime.reconcileTaskActivities([titled], runtime.getTaskActivity());
    runtime.reconcileTaskActivities([titled], runtime.getTaskActivity());

    expect(runtime.getTaskActivity().get("p\u0000background")?.taskName).toBe(titled.taskName);
    expect(onTaskTitleChanged).toHaveBeenCalledExactlyOnceWith("p", "background", titled.taskName);
    expect(readTask).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
  }
});

test("restores unopened tasks without reading histories and rejects a late snapshot after a local update", () => {
  const readTask = vi.fn();
  const manager = createProjectRuntimeManager({ readTask } as unknown as CodexlyRuntimeClient);
  const baseline = manager.getTaskActivity();
  const task = {
    projectId: "p",
    taskId: "background",
    taskName: "后台任务",
    status: "running" as const,
    requiresApproval: false,
  };
  manager.reconcileTaskActivities([task], baseline);
  expect(getTaskActivity(manager.getTaskActivity(), "p", "background").isRunning).toBe(true);
  const beforeRead = manager.getTaskActivity();
  manager.markTaskRunning("p", "other");
  manager.reconcileTaskActivities([{ ...task, taskId: "other", status: "completed" }], beforeRead);
  expect(getTaskActivity(manager.getTaskActivity(), "p", "other").isRunning).toBe(true);
  expect(readTask).not.toHaveBeenCalled();
  manager.dispose();
});

test("activity checkpoints protect status from older detail reads and repeated snapshots keep reference identity", async () => {
  const { createSnapshotResponse } = await import("./project-runtime.test-support.js");
  const manager = createProjectRuntimeManager({
    subscribeEvents: () => vi.fn(),
  } as unknown as CodexlyRuntimeClient);
  const activity = {
    projectId: "project-1",
    taskId: "background",
    taskName: "后台任务",
    status: "running" as const,
    requiresApproval: false,
    checkpoint: { sessionId: "runtime-1", sequence: 10 },
  };
  manager.reconcileTaskActivities([activity], manager.getTaskActivity());
  const current = manager.getTaskActivity();
  manager.reconcileTaskActivities([activity], current);
  expect(manager.getTaskActivity()).toBe(current);
  manager.observeSnapshot(createSnapshotResponse("background", { status: "idle", sequence: 9 }));
  expect(getTaskActivity(manager.getTaskActivity(), "project-1", "background").isRunning).toBe(
    true,
  );
  manager.dispose();
});

test.each([false, true])(
  "回答后继续输出仍清除等待，且不回退聊天水位（存在审批：%s）",
  async (requiresApproval) => {
    const { getSidebarActiveTasks } = await import("@codexly/frontend-core/sidebar-task-shortcuts");
    let emit: (event: AgentEvent) => void = () => undefined;
    const manager = createProjectRuntimeManager({
      subscribeEvents: (options: { onEvent: typeof emit }) => {
        emit = options.onEvent;
        return () => undefined;
      },
    } as unknown as CodexlyRuntimeClient);
    const task = {
      projectId: "project-1",
      taskId: "task-1",
      taskName: "异步问答",
      status: "waiting" as const,
      requiresApproval,
      checkpoint: { sessionId: "runtime-1", sequence: 5 },
    };
    const response: AgentTaskSnapshotResponse = {
      checkpoint: { sessionId: "runtime-1", sequence: 0 },
      snapshot: {
        id: task.taskId,
        projectId: task.projectId,
        title: task.taskName,
        status: "running",
        contextUsage: null,
        goal: null,
        plan: null,
        pendingRequests: [],
        pinned: false,
        settings: {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          model: "model",
          reasoningEffort: "high",
          sandboxMode: "workspace-write",
        },
        turns: [],
        turnsNextCursor: null,
        updatedAt: "2026-10-30T00:00:00Z",
      },
    };
    try {
      manager.observeSnapshot(response);
      manager.reconcileTaskActivities([task], manager.getTaskActivity());
      const baseline = manager.getTaskActivity();
      emit({
        version: 2,
        provider: "codex",
        sessionId: "runtime-1",
        sequence: 6,
        taskId: task.taskId,
        turnId: "turn-1",
        itemId: "reply",
        timestamp: response.snapshot.updatedAt,
        type: "message.delta",
        payload: { delta: "继续执行" },
      });
      // 活动摘要仅在状态变化时推进 checkpoint；处理答案也可以发生在事件流之外。
      manager.reconcileTaskActivities(
        [{ ...task, status: "running", requiresApproval: false }],
        baseline,
      );
      expect(
        getSidebarActiveTasks(manager.getTaskActivity(), new Set([task.projectId])),
      ).toMatchObject({
        approvalCount: 0,
        runningCount: 1,
        tasks: [{ status: "running" }],
      });
      // 较旧详情不能因活动摘要成功合并而重新覆盖运行状态。
      manager.observeSnapshot({
        ...response,
        checkpoint: task.checkpoint,
        snapshot: { ...response.snapshot, status: "idle" },
      });
      expect(
        getTaskActivity(manager.getTaskActivity(), task.projectId, task.taskId).isRunning,
      ).toBe(true);
    } finally {
      manager.dispose();
    }
  },
);

test.each(["completed", "interrupted", "failed"] as const)(
  "离开任务后迟到摘要不恢复已查看的 %s 提醒，新回合仍会提醒",
  (status) => {
    let emit: (event: AgentEvent) => void = () => undefined;
    const runtime = createProjectRuntimeManager({
      unsubscribeTask: () => Promise.resolve({ status: "unsubscribed" }),
      subscribeEvents: (options: { onEvent: typeof emit }) => {
        emit = options.onEvent;
        return () => undefined;
      },
    } as unknown as CodexlyRuntimeClient);
    const acknowledge = vi.fn();
    runtime.onTaskActivityViewed = acknowledge;
    const task = {
      projectId: "project-1",
      taskId: "task-1",
      taskName: "任务",
      status: status === "completed" ? ("completed" as const) : ("failed" as const),
      requiresApproval: false,
      version: 1,
      checkpoint: { sessionId: "runtime-1", sequence: 1 },
    };
    const event: AgentEvent = {
      type: "turn.completed",
      version: 2,
      provider: "codex",
      sessionId: "runtime-1",
      sequence: 1,
      taskId: task.taskId,
      turnId: "turn-1",
      timestamp: "2026-10-30T00:00:01Z",
      payload: {
        turn: { id: "turn-1", status, startedAt: null, completedAt: null, items: [], error: null },
      },
    };
    try {
      const close = runtime.observeVisibleTask(task.projectId, task.taskId);
      runtime.reconcileTaskActivities(
        [{ ...task, status: "running", checkpoint: { ...task.checkpoint, sequence: 0 } }],
        runtime.getTaskActivity(),
      );
      runtime.markTaskRunning(task.projectId, task.taskId);
      // 通过普通会话快照建立项目事件订阅。
      runtime.observeSnapshot({
        checkpoint: { ...task.checkpoint, sequence: 0 },
        snapshot: {
          id: task.taskId,
          projectId: task.projectId,
          title: task.taskName,
          status: "running",
          contextUsage: null,
          goal: null,
          plan: null,
          pendingRequests: [],
          pinned: false,
          settings: {
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            model: "model",
            reasoningEffort: "high",
            sandboxMode: "workspace-write",
          },
          turns: [],
          turnsNextCursor: null,
          updatedAt: event.timestamp,
        },
      });
      emit(event);
      expect(getTaskActivity(runtime.getTaskActivity(), task.projectId, task.taskId)).toMatchObject(
        { attention: null, isRunning: false },
      );
      close();
      runtime.viewTask(task.projectId, "other");
      runtime.reconcileTaskActivities([task], runtime.getTaskActivity());
      expect(
        getTaskActivity(runtime.getTaskActivity(), task.projectId, task.taskId).attention,
      ).toBeNull();
      expect(acknowledge).toHaveBeenCalledWith(task.projectId, task.taskId, task.version);
      runtime.reconcileTaskActivities(
        [{ ...task, version: 2, checkpoint: { ...task.checkpoint, sequence: 3 } }],
        runtime.getTaskActivity(),
      );
      expect(
        getTaskActivity(runtime.getTaskActivity(), task.projectId, task.taskId).attention,
      ).toBe(task.status);
    } finally {
      runtime.dispose();
    }
  },
);

test.each(["task", "project", "snapshot"])("移除活动后不再确认旧版本 %s", (scope) => {
  const runtime = createProjectRuntimeManager({} as CodexlyRuntimeClient);
  const acknowledge = vi.fn();
  runtime.onTaskActivityViewed = acknowledge;
  const task = {
    projectId: "p",
    taskId: "t",
    taskName: "新聊天",
    status: "completed" as const,
    requiresApproval: false,
  };
  try {
    runtime.reconcileTaskActivities([{ ...task, version: 7 }], runtime.getTaskActivity());
    if (scope === "task") runtime.forgetTask("p", "t");
    else if (scope === "project") runtime.forgetProject("p");
    else runtime.reconcileTaskActivities([], runtime.getTaskActivity());
    runtime.reconcileTaskActivities([task], runtime.getTaskActivity());
    runtime.viewTask("p", "t");
    expect(acknowledge).not.toHaveBeenCalled();
  } finally {
    runtime.dispose();
  }
});
