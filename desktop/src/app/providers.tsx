import {
  createAppQueryClient,
  ApplicationProviders,
  WorkbenchSession,
} from "@codexly/workbench/views/application-providers";
import { configureProjectFileWindow } from "@codexly/workbench/project-file-popup";
import { projectFileWindow } from "../platform/tauri/project-file-popup.js";
import { configureExternalUrlOpener } from "@codexly/frontend-core/external-url";
import { openExternalUrl } from "../platform/tauri/external-url.js";
import { configureClipboardWriter } from "@codexly/frontend-core/clipboard";
import { copyText } from "../platform/tauri/clipboard.js";
import { nativeClient } from "../features/projects/project-query-contracts.js";
import { type ReactNode, useEffect } from "react";
import { recordInternalWarning } from "../features/notifications/internal-diagnostics.js";
import { installSystemNotificationLifecycle } from "../features/notifications/system-notification-lifecycle.js";
import {
  applicationPerformanceMetrics,
  PERFORMANCE_MONITORING_ENABLED,
} from "../shared/performance/performance-metrics.js";

const queryClient = createAppQueryClient(nativeClient, (error) => {
  recordInternalWarning("action_mutation_failed", error);
});
// 只有主窗口拥有系统剪贴板写权限，同时负责提示词同步，辅助窗口不加载这些能力。
configureClipboardWriter(copyText);
configureExternalUrlOpener(openExternalUrl);
configureProjectFileWindow(projectFileWindow);

function recordVisibleDelta(event: { sessionId: string; taskId: string; sequence: number }) {
  applicationPerformanceMetrics.recordDeltaReceived(
    [event.sessionId, event.taskId, event.sequence].join(":"),
    Date.now(),
  );
}

export function AppProviders({ children }: Readonly<{ children: ReactNode }>) {
  useEffect(() => installSystemNotificationLifecycle(), []);
  return (
    <ApplicationProviders queryClient={queryClient}>
      <WorkbenchSession
        client={nativeClient}
        onWarning={recordInternalWarning}
        {...(PERFORMANCE_MONITORING_ENABLED ? { onVisibleDelta: recordVisibleDelta } : {})}
      >
        {children}
      </WorkbenchSession>
    </ApplicationProviders>
  );
}
