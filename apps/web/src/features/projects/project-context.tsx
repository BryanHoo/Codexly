import type { ReactNode } from "react";
import { ProjectProvider as SharedProjectProvider } from "@codexly/workbench/views/project-provider";
import { ProjectDataContext, useProjectData } from "./project-context-state.js";
import { codexlyClient, type CodexlyWorkbenchClient } from "./project-queries.js";
import { ScheduledTaskSyncObserver } from "../scheduled-tasks/scheduled-task-sync-observer.js";
export * from "./project-context-state.js";
import type { TaskNotifier } from "@codexly/client/runtime/project-runtime";
export function ProjectProvider({
  client = codexlyClient,
  children,
  ...props
}: Readonly<{
  client?: CodexlyWorkbenchClient;
  children: ReactNode;
  taskNotifier?: TaskNotifier;
}>) {
  return (
    <SharedProjectProvider client={client} dataContext={ProjectDataContext} {...props}>
      <PlanObserver />
      {children}
    </SharedProjectProvider>
  );
}

function PlanObserver() {
  const { capabilities, client } = useProjectData();
  return capabilities && capabilities.runtime !== "acp" ? (
    <ScheduledTaskSyncObserver client={client} />
  ) : null;
}
