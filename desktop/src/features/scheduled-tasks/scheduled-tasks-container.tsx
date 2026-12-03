import { requestSplitTaskNavigation } from "@codexly/frontend-core/split-task-navigation";
import { AcpPlanWorkspace } from "@codexly/ui/core/acp-plan-workspace";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { TEMPORARY_TASK_SCOPE_ID, type ScheduledTaskSchedule } from "@/protocol/index.js";
import { useTranslation } from "../../i18n/i18n.js";
import type { useWorkbenchShellController } from "../workbench/components/workbench-shell-controller.js";
import { AcpPlanPromptComposer } from "./acp-plan-prompt-composer.js";
import { AcpPlanScheduleFieldAdapter } from "./acp-plan-schedule-field.js";
import { readScheduledTaskRun } from "./scheduled-task-run.js";
import "../../shared/styles/scheduled-tasks.css";
import "../../i18n/scheduled-recurrence.js";

export function ScheduledTasksContainer({
  context,
  projectId,
}: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
}>) {
  const { i18n } = useTranslation("workbench");
  const queryClient = useQueryClient();
  const { client } = context;
  const preview = useCallback(
    (schedule: ScheduledTaskSchedule) => client.previewScheduledTask(schedule),
    [client],
  );

  return (
    <AcpPlanWorkspace
      client={client}
      projectId={projectId}
      projects={context.projects}
      language={i18n.resolvedLanguage ?? "zh-CN"}
      ScheduleField={AcpPlanScheduleFieldAdapter}
      preview={preview}
      renderPrompt={(prompt) => (
        <AcpPlanPromptComposer key={prompt.id} currentProjectId={projectId} context={context} {...prompt} />
      )}
      onOpenTask={async (runProjectId, taskId, signal) => {
        const response = await readScheduledTaskRun(client, runProjectId, taskId);
        if (signal.aborted) return;
        if (response === null) throw new Error(context.t("scheduledTasks.runUnavailable"));
        // 核对原生任务归属及归档状态后，预热目标页的任务快照。
        queryClient.setQueryData(["projects", runProjectId, "tasks", taskId], response);
        if (requestSplitTaskNavigation({ projectId: runProjectId, taskId })) return;
        await context.navigate(
          runProjectId === TEMPORARY_TASK_SCOPE_ID
            ? { params: { taskId }, to: "/temporary/t/$taskId" }
            : { params: { projectId: runProjectId, taskId }, to: "/p/$projectId/t/$taskId" },
        );
      }}
    />
  );
}
