import { installTaskActivitySync } from "@codexly/frontend-core/task-activity-sync";
import { useEffect } from "react";

import { acknowledgeTaskActivity, getTaskActivities, listenTaskActivityChanged } from "../../../platform/tauri/task-activity-client.js";
import { recordInternalWarning } from "../../notifications/internal-diagnostics.js";
import { useProjectActions } from "../../projects/project-context.js";

export function TaskActivityRestore() {
  const { projectRuntime } = useProjectActions();

  useEffect(() => {
    // 可见窗口在终态到达时也要确认原生活动，不能只在用户点击导航时确认。
    projectRuntime.onTaskActivityViewed = (projectId, taskId, sequence) => {
      void acknowledgeTaskActivity(projectId, taskId, sequence).catch((error: unknown) =>
        recordInternalWarning("task_activity_acknowledge_failed", error, { projectId, taskId }));
    };
    const stop = installTaskActivitySync({
      read: getTaskActivities,
      capture: () => projectRuntime.getTaskActivity(),
      apply: (tasks, baseline) => {
        projectRuntime.reconcileTaskActivities(tasks, baseline);
      },
      subscribe: listenTaskActivityChanged,
      onError: (error) => recordInternalWarning("task_activity_restore_failed", error),
      target: document, window,
    });
    return () => {
      projectRuntime.onTaskActivityViewed = undefined;
      stop();
    };
  }, [projectRuntime]);

  return null;
}
