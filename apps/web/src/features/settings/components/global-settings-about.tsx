import { AppReleaseNotesDialog } from "@codexly/ui/core/app-release-notes-dialog";
import { SettingsAbout } from "@codexly/ui/core/settings-about";
import { useErrorNotification } from "@codexly/ui/core/use-error-notification";
import { SettingsUpdateActions } from "@codexly/ui/core/settings-update-actions";
import {
  notifyActionError,
  notifyActionSuccess,
} from "../../notifications/action-notifications.js";
import type { AppInfoResponse, AppUpdateProgress } from "@codexly/protocol";
import { BookOpen, Download, FileArchive, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useTranslation } from "../../../i18n/i18n.js";
import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import { Button } from "../../../shared/components/core/button.js";
import { createAsyncActionLock } from "../../../shared/utils/async-action-lock.js";
import { SettingsField, type SettingsSectionId } from "./global-settings-fields.js";

const APP_UPDATE_PROGRESS_TRANSLATION_KEYS = {
  "backing-up": "about.progress.backingUp",
  checking: "about.progress.checking",
  completed: "about.progress.completed",
  downloading: "about.progress.downloading",
  installing: "about.progress.installing",
  "rolling-back": "about.progress.rollingBack",
} as const;

export function GlobalSettingsAbout({
  activeSection,
  appInfo,
  error,
  isPending,
  isUpdatePending,
  onRetry,
  onExportDiagnostics,
  onUpdate,
  updateProgress,
}: Readonly<{
  activeSection: SettingsSectionId;
  appInfo?: AppInfoResponse;
  error: Error | null;
  isPending: boolean;
  isUpdatePending?: boolean;
  onRetry: () => unknown;
  onExportDiagnostics: () => Promise<string>;
  onUpdate: (version: string) => Promise<void>;
  updateProgress?: AppUpdateProgress;
}>) {
  const { t } = useTranslation("settings");
  const exportLockRef = useRef(createAsyncActionLock());
  const [isExporting, setIsExporting] = useState(false);
  const updateLockRef = useRef(createAsyncActionLock());
  const checkLockRef = useRef(createAsyncActionLock());
  const [isChecking, setIsChecking] = useState(false);
  const updateCheckError = appInfo?.status === "check-failed" ? t("errors.updateCheck") : null;
  useErrorNotification(isChecking ? null : updateCheckError);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const updating = isUpdating || isUpdatePending === true;
  const retryAppInfo = useEffectEvent(onRetry);
  useEffect(() => {
    if (activeSection === "about") {
      // 每次进入“关于”页都绕过查询缓存，展示 registry 当前的最新版本。
      void retryAppInfo();
    }
  }, [activeSection]);
  const checkForUpdates = () =>
    checkLockRef.current.run(async () => {
      setIsChecking(true);
      try {
        await onRetry();
      } finally {
        setIsChecking(false);
      }
    });

  if (activeSection !== "about") return null;
  return (
    <SettingsAbout
      title={t("sections.about")}
      description={t("about.description")}
      productDescription={t("about.productDescription")}
      version={appInfo ? `${t("about.codexlyVersion")} ${appInfo.appVersion}` : undefined}
      updateTitle={t("about.update")}
      contactTitle={t("about.contact")}
      issueTitle={t("about.issueTitle")}
      issueDescription={t("about.issueDescription")}
      issueAction={t("about.issueAction")}
      diagnostics={
        <SettingsField label={t("about.diagnostics")}>
          <Button
            className="justify-self-start"
            disabled={isExporting}
            onClick={() => {
              void exportLockRef.current.run(async () => {
                setIsExporting(true);
                try {
                  const fileName = await onExportDiagnostics();
                  notifyActionSuccess(t("about.diagnosticsExported", { fileName }));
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
          <Button onClick={() => void onRetry()} size="sm" type="button" variant="ghost">
            <RefreshCw aria-hidden="true" data-icon="inline-start" />
            {t("about.retry")}
          </Button>
        </div>
      ) : (
        <>
          <SettingsField
            alignStart
            expandControl
            label={
              updateCheckError ??
              (appInfo.status === "available" && appInfo.latestVersion !== null
                ? t("about.available", { version: appInfo.latestVersion })
                : appInfo.status === "restart-required"
                  ? t("about.restartRequired")
                  : t("about.current"))
            }
          >
            <div className="w-full min-w-0 max-w-full">
              <SettingsUpdateActions
                checkAction={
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
                        className="animate-spin"
                        data-icon="inline-start"
                      />
                    ) : (
                      <RefreshCw aria-hidden="true" data-icon="inline-start" />
                    )}
                    {isChecking ? t("about.checking") : t("about.check")}
                  </Button>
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
                {appInfo.status === "available" && appInfo.latestVersion !== null ? (
                  <Button
                    disabled={updating}
                    onClick={() => {
                      const version = appInfo.latestVersion;
                      if (version === null) return;
                      void updateLockRef.current.run(async () => {
                        setIsUpdating(true);
                        try {
                          await onUpdate(version);
                          notifyActionSuccess(t("about.restartRequired"));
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
                    {updating ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="animate-spin"
                        data-icon="inline-start"
                      />
                    ) : (
                      <Download aria-hidden="true" data-icon="inline-start" />
                    )}
                    {updating
                      ? t("about.updating")
                      : t("about.updateTo", { version: appInfo.latestVersion })}
                  </Button>
                ) : null}
              </SettingsUpdateActions>
              {!updating || updateProgress === undefined ? null : (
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
            changelogUrl="https://github.com/BryanHoo/Codexly/blob/main/CHANGELOG.md"
            closeLabel={t("actions.closeReleaseNotes")}
            moreLabel={t("about.moreReleaseNotes")}
            onClose={() => {
              setReleaseNotesOpen(false);
            }}
            open={releaseNotesOpen}
            title={t("about.releaseNotesTitle", {
              version:
                (appInfo.status === "available" ? appInfo.latestVersion : null) ??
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
      <SettingsField label={t("about.source")}>
        <span className="settings-badge">{t("about.sourceName")}</span>
      </SettingsField>
    </SettingsAbout>
  );
}
