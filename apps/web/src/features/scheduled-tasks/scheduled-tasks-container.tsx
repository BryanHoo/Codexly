import { ScheduledTasksContainer as Plans } from "@codexly/workbench/views/scheduled-tasks-container";
import { WorkbenchComposer } from "../workbench/components/workbench-composer.js";
import type { useWorkbenchShellController } from "../workbench/components/workbench-shell-controller.js";

export function ScheduledTasksContainer(
  props: Readonly<{
    context: ReturnType<typeof useWorkbenchShellController>;
    projectId: string;
  }>,
) {
  return <Plans {...props} Composer={WorkbenchComposer} />;
}
