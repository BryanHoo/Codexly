import type { ReactNode } from "react";
import { ProjectProvider as SharedProjectProvider } from "@codexly/workbench/views/project-provider";
import { ProjectDataContext } from "./project-context-state.js";
import { codexlyClient, type CodexlyWorkbenchClient } from "./project-queries.js";
export * from "./project-context-state.js";
import type { TaskNotifier } from "@codexly/client/runtime/project-runtime";
export function ProjectProvider({
  client = codexlyClient,
  ...props
}: Readonly<{
  client?: CodexlyWorkbenchClient;
  children: ReactNode;
  taskNotifier?: TaskNotifier;
}>) {
  return <SharedProjectProvider client={client} dataContext={ProjectDataContext} {...props} />;
}
