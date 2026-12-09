import { useAcpAgentUpdateRequest } from "@codexly/ui/core/acp-composer-settings";
import { lazy, Suspense, useEffect } from "react";
import { loadGlobalSettingsPage } from "../../settings/components/global-settings-lazy.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";
import { refreshAppInfo } from "../../projects/app-update-query-options.js";
const LazyGlobalSettingsPage = lazy(() =>
  loadGlobalSettingsPage().then((module) => ({ default: module.GlobalSettingsPage })),
);
export function WorkbenchSettingsPage({
  context,
  projectToolsEnabled,
}: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  projectToolsEnabled: boolean;
}>) {
  const {
    client,
    access,
    appInfoQuery,
    appUpdateMutation,
    appUpdateProgressQuery,
    globalSettingsMutation,
    globalSettingsSection,
    globalSettingsQuery,
    fastModeAvailable,
    models,
    modelsQuery,
    projectOpenCapabilitiesQuery,
    queryClient,
    setGlobalSettingsSection,
  } = context;
  const updateRequest = useAcpAgentUpdateRequest()?.request;
  useEffect(() => {
    if (updateRequest && globalSettingsSection === null) setGlobalSettingsSection("acp");
  }, [updateRequest, globalSettingsSection, setGlobalSettingsSection]);
  const agentRuntime =
    context.capabilities === undefined ? "pending" : (context.capabilities.runtime ?? "legacy");
  return (
    <>
      {globalSettingsSection === null ? null : (
        <Suspense fallback={null}>
          <LazyGlobalSettingsPage
            key={agentRuntime}
            agentRuntime={agentRuntime}
            client={client}
            {...(access.status === undefined ? {} : { accessMode: access.status.mode })}
            {...(appInfoQuery.data === undefined ? {} : { appInfo: appInfoQuery.data })}
            appInfoError={appInfoQuery.error}
            apps={projectToolsEnabled ? (projectOpenCapabilitiesQuery.data?.apps ?? []) : []}
            error={
              globalSettingsQuery.error ??
              (agentRuntime === "legacy" ? modelsQuery.error : null) ??
              (projectToolsEnabled ? projectOpenCapabilitiesQuery.error : null)
            }
            isPending={
              globalSettingsQuery.isPending ||
              (agentRuntime === "legacy" && modelsQuery.isPending) ||
              (projectToolsEnabled && projectOpenCapabilitiesQuery.isPending)
            }
            fastModeAvailable={fastModeAvailable}
            initialSection={globalSettingsSection}
            isAppInfoPending={appInfoQuery.isPending}
            isAppUpdatePending={appUpdateMutation.isPending}
            {...(appUpdateProgressQuery.data?.progress === null ||
            appUpdateProgressQuery.data?.progress === undefined
              ? {}
              : { appUpdateProgress: appUpdateProgressQuery.data.progress })}
            models={models}
            onClose={() => {
              const triggerId =
                globalSettingsSection === "about"
                  ? "#global-settings-about-trigger"
                  : "#global-settings-trigger";
              setGlobalSettingsSection(null);
              requestAnimationFrame(() => {
                document.querySelector<HTMLButtonElement>(triggerId)?.focus();
              });
            }}
            onLogoutAccess={access.logout}
            onRetry={() =>
              Promise.all([
                globalSettingsQuery.refetch(),
                ...(agentRuntime === "legacy" ? [modelsQuery.refetch()] : []),
                ...(projectToolsEnabled ? [projectOpenCapabilitiesQuery.refetch()] : []),
              ])
            }
            onRetryAppInfo={() => refreshAppInfo(queryClient, client)}
            onSave={(settings, baseline = settings, idempotencyKey) =>
              globalSettingsMutation
                .mutateAsync({
                  settings,
                  baseline,
                  ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
                })
                .then(() => undefined)
            }
            onUpdate={(version) => appUpdateMutation.mutateAsync(version).then(() => undefined)}
            {...(globalSettingsQuery.data === undefined
              ? {}
              : { settings: globalSettingsQuery.data.settings })}
          />
        </Suspense>
      )}
    </>
  );
}
