import {
  createAppQueryClient,
  ApplicationProviders,
  WorkbenchSession,
} from "@codexly/workbench/views/application-providers";
import {
  getTaskRoute,
  requestSplitTaskNavigation,
} from "@codexly/frontend-core/split-task-navigation";
import { lazy, type ReactNode, Suspense } from "react";
import { ProductStartup, useProductName } from "@codexly/ui/core/product-brand";

import {
  AccessProvider,
  useAccess,
  type AccessContextValue,
} from "../features/access/access-context.js";
import { codexlyClient } from "../features/projects/project-queries.js";
import { createBrowserTaskNotifier } from "../features/notifications/browser-task-notifier.js";
import { getNotificationPreference } from "@codexly/frontend-core/notification-preference";
import { productNamePreference } from "@codexly/workbench/product-name-preference";
import { getCurrentLanguage } from "@codexly/workbench/i18n";
import { router } from "./router.js";

// 已认证的本机和浏览器会话启动时无需加载配对表单。
const PairingGate = lazy(() =>
  import("../features/access/pairing-gate.js").then(({ PairingGate }) => ({
    default: PairingGate,
  })),
);

const queryClient = createAppQueryClient(codexlyClient);

export function navigateToTaskFromNotification(projectId: string, taskId: string): void {
  // 分屏优先更新聚焦窗口，避免路由变化重置整个工作区。
  if (requestSplitTaskNavigation({ projectId, taskId })) return;
  // 交给 Router 完成应用内导航，避免整页刷新丢失瞬时弹窗状态。
  void router.navigate(getTaskRoute(projectId, taskId));
}

const taskNotifier = createBrowserTaskNotifier({
  isEnabled: getNotificationPreference,
  navigateToTask: navigateToTaskFromNotification,
});

type AppProvidersProps = Readonly<{
  children: ReactNode;
}>;

export function AccessControlledContent({
  access,
  children,
}: Readonly<{ access: AccessContextValue; children: ReactNode }>) {
  if (access.status?.authenticated === true) {
    return children;
  }
  return (
    <Suspense fallback={<AccessStartup />}>
      {access.loading ? (
        <AccessStartup />
      ) : (
        <PairingGate
          error={access.error}
          onPair={access.pair}
          onRetry={access.retry}
          pairing={access.pairing}
        />
      )}
    </Suspense>
  );
}

function AccessStartup() {
  return (
    <ProductStartup language={getCurrentLanguage()} name={useProductName(productNamePreference)} />
  );
}

function AuthenticatedWorkbench({ children }: AppProvidersProps) {
  return (
    <AccessControlledContent access={useAccess()}>
      <WorkbenchSession client={codexlyClient} taskNotifier={taskNotifier}>
        {children}
      </WorkbenchSession>
    </AccessControlledContent>
  );
}

export function AppProviders({ children }: AppProvidersProps) {
  return (
    <ApplicationProviders queryClient={queryClient}>
      <AccessProvider client={codexlyClient} queryClient={queryClient}>
        <AuthenticatedWorkbench>{children}</AuthenticatedWorkbench>
      </AccessProvider>
    </ApplicationProviders>
  );
}
