import { openExternalUrl } from "../../../platform/tauri/external-url.js";
import { AppReleaseNotesDialog } from "@codexly/ui/core/app-release-notes-dialog";
import { SettingsAbout } from "@codexly/ui/core/settings-about";
import { useErrorNotification } from "@codexly/ui/core/use-error-notification";
import { SettingsUpdateActions } from "@codexly/ui/core/settings-update-actions";
import type {
  AppInfoResponse,
  AppUpdateInstallProgress,
  AutomaticUpdate,
  ExportDiagnosticsResponse,
} from "@/protocol/index.js";
import { useQueryClient } from "@tanstack/react-query";
import { BookOpen, Download, FileArchive, LoaderCircle, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";

import { useTranslation } from "../../../i18n/i18n.js";
import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import { Button } from "../../../shared/components/core/button.js";
import { appInfoQueryKey } from "../../projects/app-update-query-options.js";
import { nativeClient } from "../../projects/project-query-contracts.js";
import { createAsyncActionLock } from "../../../shared/utils/async-action-lock.js";
import {
  notifyActionError,
  notifyActionSuccess,
} from "../../notifications/action-notifications.js";
import { SettingsField, SettingsSelect, type SettingsSectionId } from "./global-settings-fields.js";

const externalUpdateModes = ["notify", "off"] as const;
const automaticModes = ["restart", ...externalUpdateModes] as const;

export function GlobalSettingsAbout({
  activeSection,
  appInfo,
  error,
  isPending,
  onRetry,
  onExportDiagnostics,
  onUpdate,
}: Readonly<{
  activeSection: SettingsSectionId;
  appInfo?: AppInfoResponse;
  error: Error | null;
  isPending: boolean;
  onRetry: () => unknown;
  onExportDiagnostics: () => Promise<ExportDiagnosticsResponse>;
  onUpdate: (
    version: string,
    onProgress: (progress: AppUpdateInstallProgress) => void,
  ) => Promise<void>;
}>) {
  const { t, i18n } = useTranslation("settings");
  const queryClient = useQueryClient();
  const [savingMode, setSavingMode] = useState<AutomaticUpdate>();
  const checkLockRef = useRef(createAsyncActionLock());
  const [isChecking, setIsChecking] = useState(false);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const exportLockRef = useRef(createAsyncActionLock());
  const [isExporting, setIsExporting] = useState(false);
  const updateLockRef = useRef(createAsyncActionLock());
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<AppUpdateInstallProgress | null>(null);
  const updatePercentage = calculateUpdatePercentage(updateProgress);
  const updateCheckError =
    appInfo?.status === "connection-failed"
      ? t("errors.githubConnection")
      : appInfo?.status === "check-failed"
        ? t("errors.updateCheck")
        : null;
  useErrorNotification(isChecking ? null : updateCheckError);
  const checkForUpdates = () =>
    checkLockRef.current.run(async () => {
      setIsChecking(true);
      try {
        await onRetry();
      } catch (error) {
        notifyActionError(error);
      } finally {
        setIsChecking(false);
      }
    });

  if (activeSection !== "about") return null;
  const mode = savingMode ?? appInfo?.automaticUpdate;
  const version = appInfo?.latestVersion;
  const status = appInfo?.status;
  const backgroundDownloading = status === "downloading" && !isUpdating;
  const canInstall = appInfo?.canInstallUpdate !== false;
  const updateModes = canInstall ? automaticModes : externalUpdateModes;
  const showUpdateAction =
    version != null &&
    (status === "available" || status === "ready" || status === "download-failed" || isUpdating);
  const statusLabel =
    updateCheckError ??
    (status === "available" || backgroundDownloading
      ? t("about.available", { version })
      : status === "ready"
        ? t("about.ready", { version })
        : status === "download-failed"
          ? t("about.downloadFailed")
          : status === "downloading"
            ? t("about.downloadingVersion", { version })
            : status === "unchecked"
              ? t("about.unchecked")
              : t("about.current"));
  const checkedAt = appInfo?.checkedAt;
  const updateDescription = backgroundDownloading
    ? t("about.backgroundDownloadHint")
    : checkedAt == null
      ? undefined
      : t("about.lastCheck", {
          time: new Intl.DateTimeFormat(i18n.language, {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(checkedAt * 1000),
        });

  return (
    <SettingsAbout
      title={t("sections.about")}
      description={t("about.description")}
      productDescription={t("about.productDescription")}
      version={
        appInfo
          ? [`${t("about.codeagentVersion")} ${appInfo.appVersion}`, appInfo.system]
              .filter(Boolean)
              .join(" · ")
          : undefined
      }
      updateTitle={t("about.update")}
      contactTitle={t("about.contact")}
      issueTitle={t("about.issueTitle")}
      issueDescription={t("about.issueDescription")}
      issueAction={t("about.issueAction")}
      onOpenLink={(event, href) => {
        event.preventDefault();
        void openExternalUrl(href).catch(notifyActionError);
      }}
      diagnostics={
        <SettingsField label={t("about.diagnostics")}>
          <Button
            className="justify-self-start"
            disabled={isExporting}
            onClick={() => {
              void exportLockRef.current.run(async () => {
                setIsExporting(true);
                try {
                  const result = await onExportDiagnostics();
                  if (result.status === "saved") {
                    notifyActionSuccess(
                      t("about.diagnosticsExported", { fileName: result.fileName }),
                    );
                  }
                } catch (exportError) {
                  notifyActionError(exportError);
                } finally {
                  setIsExporting(false);
                }
              });
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            {isExporting ? (
              <LoaderCircle aria-hidden="true" className="animate-spin" data-icon="inline-start" />
            ) : (
              <FileArchive aria-hidden="true" data-icon="inline-start" />
            )}
            {isExporting ? t("about.exportingDiagnostics") : t("about.exportDiagnostics")}
          </Button>
        </SettingsField>
      }
    >
      {isPending ? (
        <p className="py-5 text-body-small text-muted-foreground" role="status">
          {t("about.loading")}
        </p>
      ) : error !== null || appInfo === undefined ? (
        <div className="flex items-center justify-between gap-3 py-4" role="alert">
          <p className="text-body-small text-danger">{t("errors.appInfo")}</p>
          <Button
            disabled={isChecking}
            onClick={() => void checkForUpdates()}
            size="sm"
            type="button"
            variant="ghost"
          >
            <RefreshCw aria-hidden="true" data-icon="inline-start" />
            {t("about.retry")}
          </Button>
        </div>
      ) : (
        <>
          <SettingsField
            wideControl
            label={isChecking ? t("about.checking") : statusLabel}
            {...(updateDescription && { description: updateDescription })}
          >
            <SettingsUpdateActions
              checkAction={
                backgroundDownloading ? (
                  <span
                    className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-pill bg-brand/10 px-2.5 text-label font-medium text-brand-strong"
                    role="status"
                  >
                    <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                    {t("about.backgroundDownloading")}
                  </span>
                ) : isUpdating ? null : (
                  <Button
                    disabled={isChecking}
                    onClick={() => void checkForUpdates()}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {isChecking ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="motion-safe:animate-spin"
                        data-icon="inline-start"
                      />
                    ) : (
                      <RefreshCw aria-hidden="true" data-icon="inline-start" />
                    )}
                    {isChecking ? t("about.checking") : t("about.check")}
                  </Button>
                )
              }
            >
              <Button
                onClick={() => {
                  setReleaseNotesOpen(true);
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                <BookOpen aria-hidden="true" data-icon="inline-start" />
                {t("about.releaseNotes")}
              </Button>
              {showUpdateAction && !canInstall ? (
                <Button
                  onClick={() =>
                    void openExternalUrl(`${appInfo.repositoryUrl}/releases/latest`).catch(
                      notifyActionError,
                    )
                  }
                  size="sm"
                  type="button"
                >
                  <Download aria-hidden="true" data-icon="inline-start" />
                  {t("about.downloadRelease")}
                </Button>
              ) : showUpdateAction ? (
                <Button
                  disabled={isUpdating}
                  onClick={() => {
                    void updateLockRef.current.run(async () => {
                      setIsUpdating(true);
                      setUpdateProgress(null);
                      try {
                        await onUpdate(version, setUpdateProgress);
                      } catch (error) {
                        notifyActionError(error);
                      } finally {
                        setIsUpdating(false);
                      }
                    });
                  }}
                  size="sm"
                  type="button"
                >
                  {isUpdating ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="animate-spin"
                      data-icon="inline-start"
                    />
                  ) : (
                    <Download aria-hidden="true" data-icon="inline-start" />
                  )}
                  {isUpdating
                    ? updatePercentage === null
                      ? t("about.updating")
                      : t("about.downloading", { percentage: updatePercentage })
                    : status === "ready"
                      ? t("about.restartToInstall")
                      : t("about.updateTo", { version })}
                </Button>
              ) : null}
            </SettingsUpdateActions>
          </SettingsField>
          <AppReleaseNotesDialog
            changelogUrl={appInfo.changelogUrl}
            closeLabel={t("actions.closeReleaseNotes")}
            moreLabel={t("about.moreReleaseNotes")}
            onClose={() => {
              setReleaseNotesOpen(false);
            }}
            open={releaseNotesOpen}
            title={t("about.releaseNotesTitle", { version: appInfo.releaseNotesVersion })}
          >
            <LazyMessageResponse className="text-body-small" mode="static">
              {appInfo.releaseNotes}
            </LazyMessageResponse>
          </AppReleaseNotesDialog>
        </>
      )}
      {mode !== undefined ? (
        <SettingsField
          wideControl
          label={t("about.automaticUpdate")}
          description={t(
            canInstall ? "about.automaticDescription" : "about.externalInstallDescription",
          )}
        >
          <SettingsSelect
            wide
            aria-label={t("about.automaticUpdate")}
            disabled={savingMode !== undefined}
            value={updateModes.find((value) => value === mode) ?? "notify"}
            onChange={(event) => {
              const next = updateModes.find((value) => value === event.currentTarget.value);
              if (next === undefined) return;
              setSavingMode(next);
              void nativeClient
                .setAutomaticAppUpdate(next)
                .then(() => {
                  queryClient.setQueryData<AppInfoResponse>(appInfoQueryKey, (info) =>
                    info ? { ...info, automaticUpdate: next } : info,
                  );
                })
                .catch(notifyActionError)
                .finally(() => setSavingMode(undefined));
            }}
          >
            {updateModes.map((value) => (
              <option key={value} value={value}>
                {t(`about.automaticModes.${value}`)}
              </option>
            ))}
          </SettingsSelect>
        </SettingsField>
      ) : null}
      <SettingsField
        wideControl
        label={t("about.source")}
        description={t("about.sourceDescription")}
      >
        <span className="settings-badge">{t("about.sourceName")}</span>
      </SettingsField>
    </SettingsAbout>
  );
}

function calculateUpdatePercentage(progress: AppUpdateInstallProgress | null): number | null {
  if (
    progress?.totalBytes === null ||
    progress?.totalBytes === undefined ||
    progress.totalBytes <= 0
  ) {
    return null;
  }
  return Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100));
}
