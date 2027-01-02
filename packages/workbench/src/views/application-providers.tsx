import { useEffect, type ReactNode } from "react";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CodexlyClient } from "@codexly/client";
import { installApplicationSuspensionEffects } from "@codexly/frontend-core/application-visibility";
import {
  installCatalogFocusRefresh,
  isCatalogListQuery,
} from "@codexly/frontend-core/catalog-focus-refresh";
import { installInactiveSnapshotMemoryLimit } from "@codexly/frontend-core/snapshot-memory";
import { AgentRuntimeSetupGate } from "@codexly/ui/core/agent-runtime-setup-gate";
import { configureSavedPrompts } from "@codexly/ui/core/saved-prompts-store";
import { Toaster } from "@codexly/ui/core/toaster";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { createActionMutationCache } from "../action-notifications.js";
import { getCurrentLanguage, I18nextProvider, i18n, useTranslation } from "../i18n.js";
import { productNamePreference } from "../product-name-preference.js";
import type { ProjectRuntimeOptions } from "../use-project-runtime.js";
import { ProjectProvider } from "./project-provider.js";
import { ProjectTodoProvider } from "./project-todo-provider.js";
import { ServerConnectionsProvider } from "./server-connections.js";

// 每个应用入口建立一个查询缓存。提示词同步与任务订阅必须使用同一个已配置的 SDK。
export function createAppQueryClient(client: CodexlyClient) {
  configureSavedPrompts(
    (input) => client.syncSavedPrompts(input),
    (refresh) =>
      client.subscribeWorkbenchChanges((event) => {
        // 重连、偏好或项目授权范围变化后，在当前入口重新读取可见提示词。
        if (
          event.type === "workbench.ready" ||
          (event.type === "catalog.changed" && (event.reset || event.preferences || event.projects))
        )
          refresh();
      }),
  );
  const queryClient = new QueryClient({
    mutationCache: createActionMutationCache(),
    defaultOptions: {
      queries: {
        gcTime: 2 * 60_000,
        refetchOnWindowFocus: false,
        retry: 1,
        staleTime: 30_000,
      },
    },
  });
  installInactiveSnapshotMemoryLimit(queryClient);
  return queryClient;
}

function Notifications() {
  const { t } = useTranslation("common");
  return (
    <Toaster
      containerAriaLabel={t("app.notificationRegion")}
      closeButtonAriaLabel={t("actions.close")}
    />
  );
}

export function ApplicationProviders({
  children,
  queryClient,
}: Readonly<{ children: ReactNode; queryClient: QueryClient }>) {
  useEffect(() => {
    // 只在整个页面隐藏后暂停轮询，仍可见的分屏和失焦窗口继续接收事件。
    const dispose = installApplicationSuspensionEffects((active) => {
      focusManager.setFocused(active);
    });
    return () => {
      dispose();
      focusManager.setFocused(undefined);
    };
  }, []);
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
    [queryClient],
  );

  return (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <QueryClientProvider client={queryClient}>
          {children}
          <Notifications />
        </QueryClientProvider>
      </TooltipProvider>
    </I18nextProvider>
  );
}

// 仅已授权的会话可挂载工作台。配对、文件预览和桌宠窗口不参与目录或智能体初始化。
export function WorkbenchSession({
  client,
  children,
  ...runtime
}: ProjectRuntimeOptions & Readonly<{ client: CodexlyClient; children: ReactNode }>) {
  return (
    <AgentRuntimeSetupGate
      brandPreference={productNamePreference}
      client={client}
      language={getCurrentLanguage()}
    >
      <ProjectProvider client={client} {...runtime}>
        <ProjectTodoProvider>
          <ServerConnectionsProvider>{children}</ServerConnectionsProvider>
        </ProjectTodoProvider>
      </ProjectProvider>
    </AgentRuntimeSetupGate>
  );
}
