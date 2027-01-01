import { useTranslation } from "react-i18next";
import { useWorkbenchBackgroundDraft } from "../use-workbench-background-draft.js";
import { WorkbenchBackgroundSettings } from "./workbench-background-settings.js";
import { SettingsSaveStatus } from "@codexly/ui/core/settings-save-status";
export function BackgroundSettingsField() {
  const { t } = useTranslation("settings");
  const draft = useWorkbenchBackgroundDraft();
  return (
    <div>
      <WorkbenchBackgroundSettings
        customImages={draft.customImages}
        disabled={draft.isLoading || draft.isSavingImages || draft.loadError}
        loadError={draft.loadError}
        onRetry={draft.retryLoad}
        preference={draft.background}
        onCustomFilesAdd={draft.addCustomBackgroundFiles}
        onCustomImageRemove={draft.removeCustomBackgroundImage}
        onCustomImageSelect={draft.selectCustomBackgroundImage}
        onPreferenceChange={draft.setBackground}
      />
      <SettingsSaveStatus
        status={draft.status}
        beforeLeave={draft.beforeLeave}
        labels={{
          saving: t("actions.saving"),
          saved: t("actions.saved"),
          saveError: t("errors.save"),
          retry: t("common:actions.retry"),
        }}
        onRetry={draft.retrySave}
      />
    </div>
  );
}
