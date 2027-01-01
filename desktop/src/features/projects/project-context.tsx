import type { ReactNode } from "react";
import { ProjectProvider as SharedProjectProvider } from "@codexly/workbench/views/project-provider";
import { ProjectDataContext } from "./project-context-state.js";
import { nativeClient, type NativeWorkbenchClient } from "./project-queries.js";
export * from "./project-context-state.js";
import {
  applicationPerformanceMetrics,
  PERFORMANCE_MONITORING_ENABLED,
} from "../../shared/performance/performance-metrics.js";
import { recordInternalWarning } from "../notifications/internal-diagnostics.js";
function recordVisibleDelta(event: { sessionId: string; taskId: string; sequence: number }) {
  applicationPerformanceMetrics.recordDeltaReceived(
    [event.sessionId, event.taskId, event.sequence].join(":"),
    Date.now(),
  );
}
export function ProjectProvider({
  client = nativeClient,
  children,
}: Readonly<{ client?: NativeWorkbenchClient; children: ReactNode }>) {
  return (
    <SharedProjectProvider
      client={client}
      dataContext={ProjectDataContext}
      onWarning={recordInternalWarning}
      {...(PERFORMANCE_MONITORING_ENABLED ? { onVisibleDelta: recordVisibleDelta } : {})}
    >
      {children}
    </SharedProjectProvider>
  );
}
