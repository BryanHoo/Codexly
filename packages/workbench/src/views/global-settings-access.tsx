import { LogOut } from "lucide-react";
import { useState } from "react";

import { useTranslation } from "../i18n.js";
import { Button } from "@codexly/ui/core/button";
import { SettingsField, SettingsPanel, type SettingsSectionId } from "./global-settings-fields.js";

export function GlobalSettingsAccess({
  activeSection,
  onLogout,
}: Readonly<{
  activeSection: SettingsSectionId;
  onLogout?: () => Promise<void>;
}>) {
  const { t } = useTranslation("settings");
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  return (
    <SettingsPanel activeSection={activeSection} id="access" title={t("sections.access")}>
      <SettingsField label={t("access.currentSession")}>
        <div className="flex min-w-0 flex-col items-start gap-2 py-1">
          <p className="text-body-small text-muted-foreground">{t("access.sessionDescription")}</p>
          <Button
            className="gap-2 bg-control font-medium text-danger"
            disabled={isLoggingOut || onLogout === undefined}
            onClick={() => {
              if (onLogout === undefined) return;
              setIsLoggingOut(true);
              void onLogout()
                .catch(() => undefined)
                .finally(() => {
                  setIsLoggingOut(false);
                });
            }}
            type="button"
            variant="ghost"
          >
            <LogOut aria-hidden="true" data-icon="inline-start" />
            {isLoggingOut ? t("access.loggingOut") : t("access.logout")}
          </Button>
        </div>
      </SettingsField>
    </SettingsPanel>
  );
}
