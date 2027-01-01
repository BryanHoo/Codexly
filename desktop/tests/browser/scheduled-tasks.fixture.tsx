import type { ComponentProps } from "react";
import { ScheduledTasksContainer } from "@codexly/workbench/views/scheduled-tasks-container";
import { WorkbenchComposer } from "@codexly/workbench/views/workbench-composer";
import { WorkbenchComposer as NativeComposer } from "../../src/features/workbench/components/workbench-composer.js";

type Props = Omit<ComponentProps<typeof ScheduledTasksContainer>, "Composer">;
export const Web = (props: Props) => <ScheduledTasksContainer {...props} Composer={WorkbenchComposer} />;
export const Native = (props: Props) => <ScheduledTasksContainer {...props} Composer={NativeComposer} />;
