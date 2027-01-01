import { ScheduledTasksContainer as Plans } from "@codexly/workbench/views/scheduled-tasks-container";
import { WorkbenchComposer } from "../workbench/components/workbench-composer.js";
import type { useWorkbenchShellController } from "@codexly/workbench/views/workbench-shell-controller";

export function ScheduledTasksContainer(
  props: Readonly<{
    context: ReturnType<typeof useWorkbenchShellController>;
    projectId: string;
  }>,
) {
  return <Plans {...props} Composer={WorkbenchComposer} />;
}
