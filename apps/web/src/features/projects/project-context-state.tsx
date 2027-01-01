import type { CodexlyWorkbenchClient } from "./project-queries.js";
import {
  createProjectDataContext,
  type ProjectDataContextValue as Data,
} from "@codexly/workbench/views/project-context-state";

export * from "@codexly/workbench/views/project-context-state";
export type ProjectDataContextValue = Data<CodexlyWorkbenchClient>;
export const { ProjectDataContext, useProjectData, useCompletedTasks, usePinnedProjectTasks } =
  createProjectDataContext<CodexlyWorkbenchClient>();
