import type { AppInfoResponse } from "@/protocol/index.js";
import { settingsSectionSearchKeys } from "@codexly/frontend-core/settings-navigation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { i18n } from "../../../i18n/i18n.js";
import { GlobalSettingsAbout } from "./global-settings-about.js";

const appInfo = {
  appVersion: "0.1.0",
  changelogUrl: "https://github.com/BryanHoo/Codexly/blob/main/CHANGELOG.md",
  latestVersion: null,
  releaseNotes: "",
  releaseNotesVersion: "0.1.0",
  repositoryUrl: "https://github.com/BryanHoo/Codexly",
  status: "current",
  updateAvailable: false,
} satisfies AppInfoResponse;

describe("GlobalSettingsAbout", () => {
  it.each([
    ["zh-CN", "Codex 版本", "Claude 版本", "软件更新"],
    ["en", "Codex version", "Claude version", "Software update"],
  ] as const)(
    "only displays the application version in %s",
    async (language, codex, claude, update) => {
      await i18n.changeLanguage(language);
      const markup = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(GlobalSettingsAbout, {
            activeSection: "about",
            appInfo,
            error: null,
            isPending: false,
            onExportDiagnostics: vi.fn(async () => ({ status: "cancelled" as const })),
            onRetry: vi.fn(),
            onUpdate: vi.fn(),
          }),
        ),
      );
      expect(markup).toContain(appInfo.appVersion);
      expect(markup).not.toContain(codex);
      expect(markup).not.toContain(claude);
      const labels = settingsSectionSearchKeys.about.map((key) => i18n.t(key, { ns: "settings" }));
      expect(labels).toContain(update);
      expect(labels).not.toContain(codex);
      expect(labels).not.toContain(claude);
    },
  );
});
