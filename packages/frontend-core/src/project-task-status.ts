export type ActiveTaskStatus = "approval" | "input" | "running";
export type ProjectTaskStatus = "completed" | ActiveTaskStatus;

export type TaskActivityFacts = Readonly<{
  attention: "completed" | "approval" | "input" | "failed" | null;
  isRunning: boolean;
  pendingApprovalRequestIds: ReadonlySet<string>;
  pendingInputRequestIds?: ReadonlySet<string> | undefined;
}>;

// 同一任务可边执行边提问，也可同时等待审批。查看只清除提醒，具体请求仍按 ID 等待结算。
export function getActiveTaskStatus(record: TaskActivityFacts): ActiveTaskStatus | null {
  if (record.pendingApprovalRequestIds.size || record.attention === "approval") return "approval";
  if (record.pendingInputRequestIds?.size || record.attention === "input") return "input";
  return record.isRunning ? "running" : null;
}

const statusPriority = { completed: 4, approval: 3, input: 2, running: 1 } as const;

export function getProjectTaskStatuses(
  activity: ReadonlyMap<string, TaskActivityFacts & { projectId: string }>,
): ReadonlyMap<string, ProjectTaskStatus> {
  const statuses = new Map<string, ProjectTaskStatus>();
  // 单次遍历完整活动记录，避免按项目重复扫描，也不受任务分页或搜索过滤影响。
  for (const record of activity.values()) {
    const status = record.attention === "completed" ? "completed" : getActiveTaskStatus(record);
    if (status === null) continue;
    const current = statuses.get(record.projectId);
    // 仅未查看的完成态参与聚合；查看后由原有 attention 清除流程自动回落。
    if (current === undefined || statusPriority[status] > statusPriority[current]) {
      statuses.set(record.projectId, status);
    }
  }
  return statuses;
}
