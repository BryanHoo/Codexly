import {
  createReactDiagnosticHandlers,
  installGlobalDiagnostics,
  recordApplicationError,
} from "@codexly/frontend-core/application-diagnostics";
import { recordFrontendDiagnostic } from "./diagnostics.js";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.js";
import { AppProviders } from "./app/providers.js";
import { initializeThemePreference } from "@codexly/frontend-core/theme-preference";
import { initializeAppLanguage } from "@codexly/workbench/i18n";
import "./shared/styles/globals.css";
import "@codexly/ui/core/workbench.css";

// 在启动和 React 挂载之前监听全局错误，覆盖语言资源或初始化失败。
installGlobalDiagnostics(window, recordFrontendDiagnostic);

const rootElement = document.querySelector("#root");

if (!(rootElement instanceof HTMLElement)) {
  throw new Error("Missing #root element");
}

// React 挂载前应用持久主题，避免首帧先使用错误配色。
initializeThemePreference();

// 所选语言准备好后再挂载；默认中文同步资源可直接使用，英语资源独立缓存。
void initializeAppLanguage()
  .then(() => {
    createRoot(rootElement, createReactDiagnosticHandlers(recordFrontendDiagnostic)).render(
      <StrictMode>
        <AppProviders>
          <App />
        </AppProviders>
      </StrictMode>,
    );
  })
  .catch((error: unknown) => {
    recordApplicationError(recordFrontendDiagnostic, "application_start_failed", error);
  });
