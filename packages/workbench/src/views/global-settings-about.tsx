import { openExternalUrl } from "@codexly/frontend-core/external-url";
import { AppReleaseNotesDialog } from "@codexly/ui/core/app-release-notes-dialog";
import { SettingsAbout } from "@codexly/ui/core/settings-about";
import { useErrorNotification } from "@codexly/ui/core/use-error-notification";
import { SettingsUpdateActions } from "@codexly/ui/core/settings-update-actions";
import type {
  AppUpdateProgress,
  AppUpdateInstallProgress,
  AutomaticUpdate,
} from "@codexly/protocol";
import type { ApplicationInfo } from "../app-update-query-options.js";
import { useQueryClient } from "@tanstack/react-query";
import { BookOpen, Download, FileArchive, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useTranslation } from "../i18n.js";
import { LazyMessageResponse } from "./lazy-message-response.js";
import { Button } from "@codexly/ui/core/button";
import { appInfoQueryKey, calculateUpdatePercentage } from "../app-update-query-options.js";
import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import { notifyActionError, notifyActionSuccess } from "../action-notifications.js";
import { SettingsField, SettingsSelect, type SettingsSectionId } from "./global-settings-fields.js";

const APP_UPDATE_PROGRESS_TRANSLATION_KEYS = {
  "backing-up": "about.progress.backingUp",
  checking: "about.progress.checking",
  completed: "about.progress.completed",
  downloading: "about.progress.downloading",
  installing: "about.progress.installing",
  "rolling-back": "about.progress.rollingBack",
} as const;

export type DiagnosticsExport =
  { status: "cancelled" } | { status: "saved" | "downloaded"; fileName: string };

const externalUpdateModes = ["notify", "off"] as const;
const automaticModes = ["restart", ...externalUpdateModes] as const;

export function GlobalSettingsAbout({
  activeSection,
  appInfo,
  error,
  isPending,
  isUpdatePending = false,
  updateProgress,
  onAutomaticUpdate,
  onRetry,
  onExportDiagnostics,
  onUpdate,
}: Readonly<{
  activeSection: SettingsSectionId;
  appInfo?: ApplicationInfo;
  isUpdatePending?: boolean;
  updateProgress?: AppUpdateProgress;
  onAutomaticUpdate?: (mode: AutomaticUpdate) => Promise<void>;
  error: Error | null;
  isPending: boolean;
  onRetry: () => unknown;
  onExportDiagnostics: () => Promise<DiagnosticsExport>;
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
  const [installing, setInstalling] = useState(false);
  const isUpdating = installing || isUpdatePending;
  const [transfer, setTransfer] = useState<AppUpdateInstallProgress | null>(null);
  const updatePercentage = calculateUpdatePercentage(transfer);
  const installer = appInfo && "repositoryUrl" in appInfo ? appInfo : undefined;
  const refresh = useEffectEvent(() => {
    // 系统安装器按用户选择的频率检查并推送通知。没有订阅的更新源在打开面板时刷新。
    if (!installer && !onAutomaticUpdate) void onRetry();
  });
  useEffect(() => {
    if (activeSection === "about") refresh();
  }, [activeSection]);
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
  const mode = savingMode ?? installer?.automaticUpdate;
  const version = appInfo?.latestVersion;
  const status = appInfo?.status;
  const backgroundDownloading = status === "downloading" && !isUpdating;
  const canInstall = installer?.canInstallUpdate !== false;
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
            : status === "restart-required"
              ? t("about.restartRequired")
              : status === "unchecked"
                ? t("about.unchecked")
                : t("about.current"));
  const checkedAt = installer?.checkedAt;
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
      version={
        appInfo
          ? [`${t("about.codexlyVersion")} ${appInfo.appVersion}`, installer?.system]
              .filter(Boolean)
              .join(" · ")
          : undefined
      }
      updateTitle={t("about.update")}
      contactTitle={t("about.contact")}
      issueTitle={t("about.issueTitle")}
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
                  if (result.status !== "cancelled") {
                    notifyActionSuccess(
                      t(
                        result.status === "saved"
                          ? "about.diagnosticsSaved"
                          : "about.diagnosticsExported",
                        { fileName: result.fileName },
                      ),
                    );
                  }
                } catch {
                  notifyActionError(t("about.diagnosticsExportFailed"));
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
            alignStart
            expandControl
            label={isChecking ? t("about.checking") : statusLabel}
            {...(updateDescription && { description: updateDescription })}
          >
            <div className="w-full min-w-0 max-w-full">
              <SettingsUpdateActions
                checkAction={
                  backgroundDownloading ? (
                    <span
                      className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-pill bg-brand/10 px-2.5 text-label font-medium text-brand-strong"
                      role="status"
                    >
                      <LoaderCircle
                        aria-hidden="true"
                        className="size-3.5 motion-safe:animate-spin"
                      />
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
                      void openExternalUrl(`${installer.repositoryUrl}/releases/latest`).catch(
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
                        setInstalling(true);
                        setTransfer(null);
                        try {
                          await onUpdate(version, setTransfer);
                          notifyActionSuccess(
                            t(installer ? "about.restartRequested" : "about.restartRequired"),
                          );
                        } catch (error) {
                          notifyActionError(error);
                        } finally {
                          setInstalling(false);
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
              {!isUpdating || updateProgress === undefined ? null : (
                <div aria-live="polite" className="mt-3 grid w-full min-w-0 gap-1.5">
                  <div className="flex min-w-0 items-center justify-between gap-3 text-caption text-muted-foreground">
                    <span className="min-w-0 truncate">
                      {t(APP_UPDATE_PROGRESS_TRANSLATION_KEYS[updateProgress.phase])}
                    </span>
                    <span className="shrink-0 tabular-nums">{updateProgress.percent}%</span>
                  </div>
                  <div
                    aria-label={t("about.progress.label")}
                    aria-valuemax={100}
                    aria-valuemin={0}
                    aria-valuenow={updateProgress.percent}
                    className="h-1.5 w-full overflow-hidden rounded-sm bg-control"
                    role="progressbar"
                  >
                    <div
                      className="h-full bg-brand transition-[width] duration-200 motion-reduce:transition-none"
                      style={{ width: `${String(updateProgress.percent)}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          </SettingsField>
          <AppReleaseNotesDialog
            changelogUrl={
              installer?.changelogUrl ??
              "https://github.com/BryanHoo/Codexly/blob/main/CHANGELOG.md"
            }
            closeLabel={t("actions.closeReleaseNotes")}
            moreLabel={t("about.moreReleaseNotes")}
            onClose={() => {
              setReleaseNotesOpen(false);
            }}
            open={releaseNotesOpen}
            title={t("about.releaseNotesTitle", {
              version:
                installer?.releaseNotesVersion ??
                (status === "available" ? version : null) ??
                appInfo.appVersion,
            })}
          >
            {appInfo.releaseNotes === null ? (
              <p className="text-body-small text-muted-foreground">
                {t("about.releaseNotesUnavailable")}
              </p>
            ) : (
              <LazyMessageResponse className="text-body-small" mode="static">
                {appInfo.releaseNotes}
              </LazyMessageResponse>
            )}
          </AppReleaseNotesDialog>
        </>
      )}
      {mode !== undefined && onAutomaticUpdate ? (
        <SettingsField
          wideControl
          label={t("about.automaticUpdate")}
          {...(!canInstall && { description: t("about.externalInstallDescription") })}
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
              void onAutomaticUpdate(next)
                .then(() => {
                  queryClient.setQueryData<ApplicationInfo>(appInfoQueryKey, (info) =>
                    info && "repositoryUrl" in info ? { ...info, automaticUpdate: next } : info,
                  );
                })
                .catch(notifyActionError)
                .finally(() => {
                  setSavingMode(undefined);
                });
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
      <SettingsField wideControl label={t("about.source")}>
        <span className="settings-badge">
          {t(installer || onAutomaticUpdate ? "about.releaseSource" : "about.sourceName")}
        </span>
      </SettingsField>
    </SettingsAbout>
  );
}
