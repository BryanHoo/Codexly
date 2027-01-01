import { useWorkbenchUpdates } from "@codexly/workbench/views/workbench-updates";
import { useAccess } from "../../access/access-context.js";
import { lazy, Suspense } from "react";
import { loadGlobalSettingsPage } from "../../settings/components/global-settings-lazy.js";
import type { useWorkbenchShellController } from "@codexly/workbench/views/workbench-shell-controller";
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
  const access = useAccess();
  const {
    client,
    globalSettingsMutation,
    globalSettingsSection,
    globalSettingsQuery,
    fastModeAvailable,
    models,
    modelsQuery,
    projectOpenCapabilitiesQuery,
    setGlobalSettingsSection,
  } = context;
  const { appInfoQuery, checkForUpdates, install, updateProgress } = useWorkbenchUpdates();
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
            {...(appInfoQuery.data && !("repositoryUrl" in appInfoQuery.data)
              ? { appInfo: appInfoQuery.data }
              : {})}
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
            isAppUpdatePending={install.isPending}
            {...(updateProgress ? { appUpdateProgress: updateProgress } : {})}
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
            onRetryAppInfo={checkForUpdates}
            onSave={(settings, baseline = settings, idempotencyKey) =>
              globalSettingsMutation
                .mutateAsync({
                  settings,
                  baseline,
                  ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
                })
                .then(() => undefined)
            }
            onUpdate={(version) => install.mutateAsync({ version })}
            {...(globalSettingsQuery.data === undefined
              ? {}
              : { settings: globalSettingsQuery.data.settings })}
          />
        </Suspense>
      )}
    </>
  );
}
