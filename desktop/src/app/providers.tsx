import { configureProjectFileWindow } from "@codexly/workbench/project-file-popup";
import { projectFileWindow } from "../platform/tauri/project-file-popup.js";
import { configureExternalUrlOpener } from "@codexly/frontend-core/external-url";
import { openExternalUrl } from "../platform/tauri/external-url.js";
import { configureClipboardWriter } from "@codexly/frontend-core/clipboard";
import { copyText } from "../platform/tauri/clipboard.js";
import { configureSavedPrompts } from "@codexly/ui/core/saved-prompts-store";
import { nativeClient } from "../features/projects/project-query-contracts.js";
import { installCatalogFocusRefresh, isCatalogListQuery } from "@codexly/frontend-core/catalog-focus-refresh";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { Toaster } from "@codexly/ui/core/toaster";

import { ProjectProvider } from "../features/projects/project-context.js";
import { recordInternalWarning } from "../features/notifications/internal-diagnostics.js";
import { createActionMutationCache } from "@codexly/workbench/action-notifications";
import { EngineSetupGate } from "../features/runtime/components/engine-setup-gate.js";
import { ProjectTodoProvider } from "@codexly/workbench/views/project-todo-provider";
import { I18nextProvider, i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../shared/components/core/tooltip.js";
import { installApplicationSuspensionEffects } from "@codexly/frontend-core/application-visibility";
import { useTranslation } from "@codexly/workbench/i18n";
import { installInactiveSnapshotMemoryLimit } from "./snapshot-memory.js";
import { installSystemNotificationLifecycle } from "../features/notifications/system-notification-lifecycle.js";

export const DEFAULT_QUERY_GC_TIME_MS = 2 * 60_000;

export function createAppQueryClient() {
  const queryClient = new QueryClient({
    mutationCache: createActionMutationCache((error)=>recordInternalWarning("action_mutation_failed",error)),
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
// 只有主窗口拥有系统剪贴板写权限，同时负责提示词同步，辅助窗口不加载这些能力。
configureClipboardWriter(copyText);
configureExternalUrlOpener(openExternalUrl);
configureProjectFileWindow(projectFileWindow);
configureSavedPrompts((input)=>nativeClient.syncSavedPrompts(input));

type AppProvidersProps = Readonly<{
  children: ReactNode;
}>;

function ApplicationSuspensionEffects() {
  useEffect(() => installSystemNotificationLifecycle(), []);
  useEffect(() => {
    const dispose = installApplicationSuspensionEffects((active) => focusManager.setFocused(active));
    return () => {
      dispose();
      focusManager.setFocused(undefined);
    };
  }, []);
  return null;
}

function CatalogFocusRefresh() {
  useEffect(() => installCatalogFocusRefresh(() => {
    void queryClient.invalidateQueries({ predicate: (query) => isCatalogListQuery(query.queryKey, query.state.dataUpdatedAt), refetchType: "active" }, { cancelRefetch: false });
  }, window, document), []);
  return null;
}

function AppProviderContent({ children }: AppProvidersProps) {
  const { t } = useTranslation("common");
  return (
    <>
      <EngineSetupGate>
          <ProjectProvider>
            <ProjectTodoProvider>
              {children}
            </ProjectTodoProvider>
          </ProjectProvider>
      </EngineSetupGate>
      <Toaster
        containerAriaLabel={t("app.notificationRegion")}
        closeButtonAriaLabel={t("actions.close")}
      />
    </>
  );
}

export function AppProviders({ children }: AppProvidersProps) {
  // SPA 生命周期内复用同一个 QueryClient，避免导航时丢失服务端状态缓存。
  return (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <QueryClientProvider client={queryClient}>
          <CatalogFocusRefresh />
          <ApplicationSuspensionEffects />
          <AppProviderContent>{children}</AppProviderContent>
        </QueryClientProvider>
      </TooltipProvider>
    </I18nextProvider>
  );
}
