import { AcpPlanWorkspace } from "@codexly/ui/core/acp-plan-workspace";
import { useCallback } from "react";

import type { ScheduledTaskSchedule } from "@/protocol/index.js";
import { useTranslation } from "../../i18n/i18n.js";
import type { useWorkbenchShellController } from "../workbench/components/workbench-shell-controller.js";
import { AcpPlanPromptComposer } from "./acp-plan-prompt-composer.js";
import { AcpPlanScheduleFieldAdapter } from "@codexly/workbench/views/acp-plan-schedule-field";
import "@codexly/ui/core/scheduled-tasks.css";

export function ScheduledTasksContainer({
  context,
  projectId,
}: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
}>) {
  const { i18n } = useTranslation("workbench");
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
      runUnavailable={context.t("scheduledTasks.runUnavailable")}
      navigate={context.navigate}
    />
  );
}
