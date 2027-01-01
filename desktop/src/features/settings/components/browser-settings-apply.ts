import { changeAppLanguage } from "@codexly/workbench/i18n";
import type { SupportedLanguage } from "@codexly/workbench/language-preference";
import { setNotificationPreference } from "@codexly/frontend-core/notification-preference";
import { setThemePreference, type ThemePreference } from "@codexly/frontend-core/theme-preference";

export type BrowserSettingsChanges = Readonly<{
  language?: SupportedLanguage;
  notificationsEnabled?: boolean;
  theme?: ThemePreference;
}>;

export async function applyBrowserSettingsChanges(
  changes: BrowserSettingsChanges,
): Promise<void> {
  if (changes.theme !== undefined && typeof window !== "undefined") {
    setThemePreference(changes.theme);
  }
  if (changes.notificationsEnabled !== undefined) {
    setNotificationPreference(changes.notificationsEnabled);
  }
  if (changes.language !== undefined) {
    await changeAppLanguage(changes.language);
  }
}
