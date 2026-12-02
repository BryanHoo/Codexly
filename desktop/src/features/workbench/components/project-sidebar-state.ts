import type { AgentTask } from "@/protocol/index.js";

export function groupTasksByProjectId(
  tasks: readonly AgentTask[],
): ReadonlyMap<string, readonly AgentTask[]> {
  const tasksByProjectId = new Map<string, AgentTask[]>();
  for (const task of tasks) {
    const projectTasks = tasksByProjectId.get(task.projectId);
    if (projectTasks === undefined) {
      tasksByProjectId.set(task.projectId, [task]);
    } else {
      projectTasks.push(task);
    }
  }
  return tasksByProjectId;
}
