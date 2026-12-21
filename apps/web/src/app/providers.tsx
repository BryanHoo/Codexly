import { installApplicationSuspensionEffects } from "@codexly/frontend-core/application-visibility";
import { notifyAcpProjectCapacity } from "@codexly/ui/core/notifications";
import { configureSavedPrompts } from "@codexly/ui/core/saved-prompts-store";
import {
  installCatalogFocusRefresh,
  isCatalogListQuery,
} from "@codexly/frontend-core/catalog-focus-refresh";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { requestSplitTaskNavigation } from "@codexly/frontend-core/split-task-navigation";
import { lazy, type ReactNode, Suspense, useEffect } from "react";
import { Toaster } from "@codexly/ui/core/toaster";
import { ProductStartup, useProductName } from "@codexly/ui/core/product-brand";

import { ProjectProvider } from "../features/projects/project-context.js";
import {
  AccessProvider,
  useAccess,
  type AccessContextValue,
} from "../features/access/access-context.js";
import { codexlyClient } from "../features/projects/project-queries.js";
import { createBrowserTaskNotifier } from "../features/notifications/browser-task-notifier.js";
import { createActionMutationCache } from "../features/notifications/action-notifications.js";
import { EngineSetupGate } from "../features/provider-connection/components/engine-setup-gate.js";
import { ComposerDraftProvider } from "../features/workbench/composer-draft-context.js";
import { ProjectTodoProvider } from "../features/workbench/project-todo-context.js";
import { getNotificationPreference } from "../features/settings/notification-preference.js";
import { productNamePreference } from "../features/settings/product-name-preference.js";
import { getCurrentLanguage, I18nextProvider, i18n } from "../i18n/i18n.js";
import { TooltipProvider } from "../shared/components/core/tooltip.js";
import { useTranslation } from "../i18n/i18n.js";
import { installInactiveSnapshotMemoryLimit } from "./snapshot-memory.js";
import { router } from "./router.js";

export const DEFAULT_QUERY_GC_TIME_MS = 2 * 60_000;

// 已认证的本机和浏览器会话启动时无需加载配对表单。
const PairingGate = lazy(() =>
  import("../features/access/pairing-gate.js").then(({ PairingGate }) => ({
    default: PairingGate,
  })),
);

export function createAppQueryClient() {
  const queryClient = new QueryClient({
    mutationCache: createActionMutationCache(),
    defaultOptions: {
      queries: {
        gcTime: DEFAULT_QUERY_GC_TIME_MS,
        refetchOnWindowFocus: false,
        retry: 1,
        staleTime: 30_000,
      },
    },
  });
  installInactiveSnapshotMemoryLimit(queryClient);
  return queryClient;
}

const queryClient = createAppQueryClient();
codexlyClient.setProjectCapacityListener(notifyAcpProjectCapacity);
configureSavedPrompts((input) => codexlyClient.syncSavedPrompts(input));

export function navigateToTaskFromNotification(projectId: string, taskId: string): void {
  // 分屏优先更新聚焦窗口，避免路由变化重置整个工作区。
  if (requestSplitTaskNavigation({ projectId, taskId })) return;
  // 交给 Router 完成应用内导航，避免整页刷新丢失瞬时弹窗状态。
  void (projectId === TEMPORARY_TASK_SCOPE_ID
    ? router.navigate({ params: { taskId }, to: "/temporary/t/$taskId" })
    : router.navigate({ params: { projectId, taskId }, to: "/p/$projectId/t/$taskId" }));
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

function CatalogFocusRefresh() {
  useEffect(
    () =>
      installCatalogFocusRefresh(
        () => {
          void queryClient.invalidateQueries(
            {
              predicate: (query) => isCatalogListQuery(query.queryKey, query.state.dataUpdatedAt),
              refetchType: "active",
            },
            { cancelRefetch: false },
          );
        },
        window,
        document,
      ),
    [],
  );
  return null;
}

function AppProviderContent({ children }: AppProvidersProps) {
  const access = useAccess();
  const { t } = useTranslation("common");
  return (
    <>
      <AccessControlledContent access={access}>
        <EngineSetupGate>
          <ProjectProvider taskNotifier={taskNotifier}>
            <ProjectTodoProvider>
              <ComposerDraftProvider>{children}</ComposerDraftProvider>
            </ProjectTodoProvider>
          </ProjectProvider>
        </EngineSetupGate>
      </AccessControlledContent>
      <Toaster
        containerAriaLabel={t("app.notificationRegion")}
        closeButtonAriaLabel={t("actions.close")}
      />
    </>
  );
}

export function AppProviders({ children }: AppProvidersProps) {
  useEffect(() => installApplicationSuspensionEffects(), []);
  // SPA 生命周期内复用同一个 QueryClient，避免导航时丢失服务端状态缓存。
  return (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <QueryClientProvider client={queryClient}>
          <CatalogFocusRefresh />
          <AccessProvider client={codexlyClient} queryClient={queryClient}>
            <AppProviderContent>{children}</AppProviderContent>
          </AccessProvider>
        </QueryClientProvider>
      </TooltipProvider>
    </I18nextProvider>
  );
}
