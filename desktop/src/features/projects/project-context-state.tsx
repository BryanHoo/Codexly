import type { NativeWorkbenchClient } from "./project-queries.js";
import {
  createProjectDataContext,
  type ProjectDataContextValue as Data,
} from "@codexly/workbench/views/project-context-state";

export * from "@codexly/workbench/views/project-context-state";
export type ProjectDataContextValue = Data<NativeWorkbenchClient>;
export const { ProjectDataContext, useProjectData, useCompletedTasks, usePinnedProjectTasks } =
  createProjectDataContext<NativeWorkbenchClient>();
