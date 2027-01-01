import type { ReactNode } from "react";
import { ProjectProvider as SharedProjectProvider } from "@codexly/workbench/views/project-provider";
import { codexlyClient, type CodexlyClient } from "./project-queries.js";
export * from "@codexly/workbench/views/project-context-state";
import type { TaskNotifier } from "@codexly/client/runtime/project-runtime";
export function ProjectProvider({
  client = codexlyClient,
  ...props
}: Readonly<{
  client?: CodexlyClient;
  children: ReactNode;
  taskNotifier?: TaskNotifier;
}>) {
  return <SharedProjectProvider client={client} {...props} />;
}
