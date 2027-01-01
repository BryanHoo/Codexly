import { TEMPORARY_TASK_SCOPE_ID, type AgentTask, type Project } from "@codexly/protocol";
import { getActiveTaskStatus } from "@codexly/frontend-core/project-task-status";

import type { TaskActivityMap, TaskActivityRecord } from "@codexly/client/runtime/task-activity";

export type WorkbenchPetTaskActivity = Readonly<{
  projectId: string;
  rootPath?: string;
  status: "completed" | "running" | "waiting";
  taskId: string;
  taskName: string;
}>;

export type WorkbenchPetActivity = Readonly<{
  animationName: "failed" | "idle" | "review" | "running" | "waiting";
  tasks: readonly WorkbenchPetTaskActivity[];
}>;

function taskKey(projectId: string, taskId: string): string {
  return `${projectId}\u0000${taskId}`;
}

export function deriveWorkbenchPetActivity(
  projects: readonly Project[],
  tasks: readonly AgentTask[],
  taskActivity: TaskActivityMap,
): WorkbenchPetActivity {
  const projectRootPaths = new Map<string, string>();
  const taskNames = new Map(tasks.map((task) => [taskKey(task.projectId, task.id), task.title]));
  for (const project of projects) {
    const rootPath = project.roots[0]?.path;
    if (rootPath !== undefined) projectRootPaths.set(project.id, rootPath);
  }

  return presentPetActivity(taskActivity.values(), projectRootPaths, taskNames);
}

// 消息来自同一份后台活动快照，独立系统窗口和工作台的提示优先级必须一致。
// 浏览器只有当前可见项目的摘要，不能为已无权访问的项目补出可点击入口。
export function presentPetActivity(
  records: Iterable<TaskActivityRecord & { rootPath?: string }>,
  projectRootPaths?: ReadonlyMap<string, string>,
  taskNames?: ReadonlyMap<string, string>,
): WorkbenchPetActivity {
  const activeTasks: WorkbenchPetTaskActivity[] = [];
  let failed = false;
  let review = false;
  let running = false;
  let waiting = false;
  for (const record of records) {
    const status = getActiveTaskStatus(record);
    const awaitingInput = status === "approval" || status === "input";
    const completed = record.attention === "completed";
    waiting ||= awaitingInput;
    failed ||= record.attention === "failed";
    running ||= record.isRunning;
    review ||= completed;

    // 后台完成提醒由 viewTask 清除，在用户进入对应 Task 前持续保留气泡。
    if (!record.isRunning && !awaitingInput && !completed) {
      continue;
    }
    const rootPath = record.rootPath ?? projectRootPaths?.get(record.projectId);
    if (projectRootPaths && rootPath === undefined && record.projectId !== TEMPORARY_TASK_SCOPE_ID)
      continue;
    activeTasks.push({
      projectId: record.projectId,
      ...(rootPath === undefined ? {} : { rootPath }),
      status: awaitingInput ? "waiting" : completed ? "completed" : "running",
      taskId: record.taskId,
      taskName:
        taskNames?.get(taskKey(record.projectId, record.taskId)) ??
        record.taskName ??
        record.taskId,
    });
  }

  return {
    animationName: waiting
      ? "waiting"
      : failed
        ? "failed"
        : running
          ? "running"
          : review
            ? "review"
            : "idle",
    tasks: activeTasks,
  };
}
