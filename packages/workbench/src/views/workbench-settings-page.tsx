import { useWorkbenchUpdates } from "./workbench-updates.js";
import { AccessContext } from "../access-context.js";
import type { WorkbenchHost } from "../workbench-host.js";
import { lazy, Suspense, useContext } from "react";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { useTranslation } from "../i18n.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";
const LazyGlobalSettingsPage = lazy(() =>
  import("./global-settings-page.js").then((module) => ({ default: module.GlobalSettingsPage })),
);
export function WorkbenchSettingsPage({
  context,
  host,
  projectToolsEnabled,
}: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  host: Pick<WorkbenchHost, "native" | "exportDiagnostics">;
  projectToolsEnabled: boolean;
}>) {
  const access = useContext(AccessContext);
  // 代理也返回 local，但没有直接管理主机入口的权限。已配对设备只能退出自身会话。
  const accessMode = host.native
    ? "desktop"
    : access?.status?.mode === "lan"
      ? "lan"
      : access?.status?.remoteFiles
        ? "proxy"
        : "local";
  const { t } = useTranslation("settings");
  const {
    client,
    globalSettingsMutation,
    globalSettingsSection,
    globalSettingsQuery,
    models,
    modelsQuery,
    projectOpenCapabilitiesQuery,
    setGlobalSettingsSection,
  } = context;
  const { appInfoQuery, checkForUpdates, install, updateProgress } = useWorkbenchUpdates();
  const agentRuntime =
    context.capabilities === undefined ? "pending" : (context.capabilities.runtime ?? "legacy");
  if (globalSettingsSection === null) return null;
  return (
    <Suspense fallback={<LoadingSkeleton variant="settings" label={t("loading")} />}>
      <LazyGlobalSettingsPage
        key={agentRuntime}
        agentRuntime={agentRuntime}
        client={client}
        accessMode={accessMode}
        {...(appInfoQuery.data ? { appInfo: appInfoQuery.data } : {})}
        appInfoError={appInfoQuery.error}
        apps={projectToolsEnabled ? (projectOpenCapabilitiesQuery.data?.apps ?? []) : []}
        error={
          globalSettingsQuery.error ??
          (agentRuntime === "legacy" ? modelsQuery.error : null) ??
          (projectToolsEnabled ? projectOpenCapabilitiesQuery.error : null)
        }
        isPending={
          globalSettingsQuery.isPending ||
          (agentRuntime === "legacy" && modelsQuery.isLoading) ||
          (projectToolsEnabled && projectOpenCapabilitiesQuery.isPending)
        }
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
        {...(access ? { onLogoutAccess: access.logout } : {})}
        onExportDiagnostics={() => host.exportDiagnostics(client, appInfoQuery.data)}
        {...(host.native
          ? {
              systemSettings: <host.native.SystemSettings />,
              onAutomaticUpdate: host.native.setAutomaticUpdate,
            }
          : {})}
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
        onUpdate={(version, onProgress) => install.mutateAsync({ version, onProgress })}
        {...(globalSettingsQuery.data === undefined
          ? {}
          : { settings: globalSettingsQuery.data.settings })}
      />
    </Suspense>
  );
}
