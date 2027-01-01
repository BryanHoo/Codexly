import {
  listActiveTaskActivities,
  type ActiveTaskActivity,
  type TaskActivityMap,
} from "@codexly/client/runtime/task-activity";

export type TaskBoardTask = Readonly<{
  id: string;
  projectId: string;
  startedAt?: string;
  status?: ActiveTaskActivity["status"];
  title: string;
  updatedAt?: string;
}>;

export function groupTaskBoardTasks(activity: TaskActivityMap, projectId: string | null) {
  const approval: ActiveTaskActivity[] = [];
  const running: ActiveTaskActivity[] = [];
  for (const task of listActiveTaskActivities(activity)) {
    if (projectId !== null && task.projectId !== projectId) continue;
    // 复用原有待处理列，卡片自身保留审批和回答的区别。
    (task.status === "running" ? running : approval).push(task);
  }
  return { approval, running } as const;
}
