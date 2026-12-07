import { Switch } from "@codexly/ui/core/switch";
import { ProductLogoInput } from "@codexly/ui/core/product-logo-input";
import { ProductNameInput } from "@codexly/ui/core/product-name-input";
import { productLogoPreference, productNamePreference } from "../product-name-preference.js";
import type { ApplicationPreferences } from "@codexly/protocol/application-preferences";
import { ConversationDisplaySwitch } from "@codexly/ui/core/conversation-display-preferences";
import { conversationDisplayPreferences } from "../conversation-display-preferences.js";
import type { ProjectOpenApp } from "@codexly/protocol";
import "../../../i18n/settings-general.js";
import { MonitorCog, Moon, Sun } from "lucide-react";

import { useTranslation } from "../../../i18n/i18n.js";
import type { SupportedLanguage } from "../../../i18n/language-preference.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import type { ThemePreference } from "../theme-preference.js";
import {
  SettingsField,
  SettingsGroup,
  SettingsSelect,
  type SettingsSectionId,
} from "./global-settings-fields.js";

import { BackgroundSettingsField } from "./background-settings-field.js";

const themeOptions = [
  { value: "system", icon: MonitorCog, label: "automatic", aria: "automaticMode" },
  { value: "light", icon: Sun, label: "light", aria: "lightMode" },
  { value: "dark", icon: Moon, label: "dark", aria: "darkMode" },
] as const;

export function GeneralSettingsPanel({
  activeSection,
  apps,
  settings,
  language,
  notificationsEnabled,
  theme,
  onFollowUpChange,
  onDefaultOpenAppChange,
  onLanguageChange,
  onProductNameChange,
  onNotificationsChange,
  onThemeChange,
}: Readonly<{
  activeSection: SettingsSectionId;
  apps: readonly ProjectOpenApp[];
  settings: Pick<ApplicationPreferences, "followUpBehavior" | "defaultOpenAppId">;
  language: SupportedLanguage;
  notificationsEnabled: boolean;
  theme: ThemePreference;
  onFollowUpChange: (behavior: ApplicationPreferences["followUpBehavior"]) => void;
  onDefaultOpenAppChange: (appId: ApplicationPreferences["defaultOpenAppId"]) => void;
  onLanguageChange: (language: SupportedLanguage) => void;
  onProductNameChange: (name: string) => void;
  onNotificationsChange: (enabled: boolean) => void;
  onThemeChange: (theme: ThemePreference) => void;
}>) {
  const { t } = useTranslation("settings");
  if (activeSection !== "appearance") return null;
  return (
    <section id="settings-panel-appearance">
      <h1 className="mb-6 text-xl font-semibold">{t("sections.appearance")}</h1>
      <div className="space-y-6">
        <SettingsGroup title={t("general.preferences")}>
          <SettingsField label={t("fields.productName")}>
            <ProductNameInput
              label={t("fields.productName")}
              preference={productNamePreference}
              onSave={onProductNameChange}
            />
          </SettingsField>
          <SettingsField label={t("fields.productLogo")} description={t("productLogo.description")}>
            <ProductLogoInput
              preference={productLogoPreference}
              labels={{
                upload: t("productLogo.upload"),
                remove: t("productLogo.remove"),
                invalid: t("productLogo.invalid"),
                saving: t("actions.saving"),
                saved: t("actions.saved"),
                saveError: t("errors.save"),
                retry: t("common:actions.retry"),
              }}
            />
          </SettingsField>
          {apps.some((app) => app.kind !== "system-default") ? (
            <SettingsField
              label={t("fields.defaultOpenWith")}
              description={t("general.openAppDescription")}
            >
              <SettingsSelect
                aria-label={t("fields.defaultOpenWith")}
                value={settings.defaultOpenAppId ?? ""}
                onChange={(event) => {
                  onDefaultOpenAppChange(
                    (event.currentTarget.value ||
                      null) as ApplicationPreferences["defaultOpenAppId"],
                  );
                }}
              >
                <option value="">{t("integration.automatic")}</option>
                {settings.defaultOpenAppId &&
                !apps.some((app) => app.id === settings.defaultOpenAppId) ? (
                  <option disabled value={settings.defaultOpenAppId}>
                    {settings.defaultOpenAppId}
                  </option>
                ) : null}
                {apps
                  .filter((app) => app.kind !== "system-default")
                  .map((app) => (
                    <option key={app.id} value={app.id}>
                      {app.name}
                    </option>
                  ))}
              </SettingsSelect>
            </SettingsField>
          ) : null}
          <SettingsField
            label={t("appearance.language")}
            description={t("general.languageDescription")}
          >
            <SettingsSelect
              aria-label={t("appearance.language")}
              value={language}
              onChange={(event) => {
                onLanguageChange(event.currentTarget.value as SupportedLanguage);
              }}
            >
              <option value="zh-CN">{t("languages.zhCN")}</option>
              <option value="en">{t("languages.en")}</option>
            </SettingsSelect>
          </SettingsField>
          <SettingsField
            label={t("appearance.colorMode")}
            description={t("general.themeDescription")}
          >
            <div
              className="settings-segmented grid w-40 grid-cols-3 rounded-control p-0.5"
              role="group"
              aria-label={t("appearance.colorMode")}
            >
              {themeOptions.map(({ value, icon: Icon, label, aria }) => (
                <Tooltip key={value}>
                  <TooltipTrigger asChild>
                    <Button
                      aria-label={t(`appearance.${aria}`)}
                      aria-pressed={theme === value}
                      className="settings-segmented-item h-7 min-w-0 px-2 text-muted-foreground"
                      variant="ghost"
                      type="button"
                      onClick={() => {
                        onThemeChange(value);
                      }}
                    >
                      <Icon aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t(`appearance.${label}`)}</TooltipContent>
                </Tooltip>
              ))}
            </div>
          </SettingsField>
          <BackgroundSettingsField />
        </SettingsGroup>
        <SettingsGroup title={t("general.editor")}>
          <SettingsField
            label={t("general.inspectorInitiallyOpen")}
            description={t("general.inspectorInitiallyOpenDescription")}
          >
            <ConversationDisplaySwitch
              store={conversationDisplayPreferences}
              preference="inspectorInitiallyOpen"
              label={t("general.inspectorInitiallyOpen")}
            />
          </SettingsField>
          <SettingsField
            label={t("general.stickyPrompt")}
            description={t("general.stickyPromptDescription")}
          >
            <ConversationDisplaySwitch
              store={conversationDisplayPreferences}
              preference="stickyPrompt"
              label={t("general.stickyPrompt")}
            />
          </SettingsField>
          <SettingsField
            label={t("general.messageNavigation")}
            description={t("general.messageNavigationDescription")}
          >
            <ConversationDisplaySwitch
              store={conversationDisplayPreferences}
              preference="navigation"
              label={t("general.messageNavigation")}
            />
          </SettingsField>
          <SettingsField
            label={t("general.independentFileDiffs")}
            description={t("general.independentFileDiffsDescription")}
          >
            <ConversationDisplaySwitch
              store={conversationDisplayPreferences}
              preference="independentFileDiffs"
              label={t("general.independentFileDiffs")}
            />
          </SettingsField>
          <SettingsField
            label={t("fields.followUpMessages")}
            description={t("general.followUpDescription")}
          >
            <div
              className="settings-segmented grid w-40 grid-cols-2 rounded-control p-0.5"
              role="group"
              aria-label={t("fields.followUpMessages")}
            >
              {(["queue", "steer"] as const).map((value) => (
                <Button
                  key={value}
                  aria-pressed={settings.followUpBehavior === value}
                  className="settings-segmented-item h-7 px-3 text-body-small text-muted-foreground"
                  variant="ghost"
                  type="button"
                  onClick={() => {
                    onFollowUpChange(value);
                  }}
                >
                  {t(`followUp.${value}`)}
                </Button>
              ))}
            </div>
          </SettingsField>
        </SettingsGroup>
        <SettingsGroup title={t("appearance.notifications")}>
          <SettingsField
            label={t("general.taskNotifications")}
            description={t("general.notificationsDescription")}
          >
            <Switch
              aria-label={t("general.taskNotifications")}
              checked={notificationsEnabled}
              onCheckedChange={onNotificationsChange}
            />
          </SettingsField>
        </SettingsGroup>
      </div>
    </section>
  );
}
