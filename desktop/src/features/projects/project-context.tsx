import type { ReactNode } from "react";
import { ProjectProvider as SharedProjectProvider } from "@codexly/workbench/views/project-provider";
import { nativeClient, type CodexlyClient } from "./project-queries.js";
export * from "@codexly/workbench/views/project-context-state";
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
}: Readonly<{ client?: CodexlyClient; children: ReactNode }>) {
  return (
    <SharedProjectProvider
      client={client}
      onWarning={recordInternalWarning}
      {...(PERFORMANCE_MONITORING_ENABLED ? { onVisibleDelta: recordVisibleDelta } : {})}
    >
      {children}
    </SharedProjectProvider>
  );
}
