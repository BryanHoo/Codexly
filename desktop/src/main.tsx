import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { I18nextProvider, i18n, initializeAppLanguage } from "@codexly/workbench/i18n";
import { configureDevicePreferences } from "@codexly/frontend-core/device-preferences";
import { appPreferenceStorage, initializeAppStorage } from "./platform/tauri/app-storage.js";
import {
  createReactDiagnosticHandlers,
  installGlobalDiagnostics,
  recordApplicationError,
  recordInternalWarning,
} from "@codexly/frontend-core/application-diagnostics";
import { recordFrontendDiagnostic } from "./platform/tauri/diagnostics.js";
import { handleExternalLink } from "./platform/tauri/external-url.js";
import { installPerformanceMonitoring } from "./shared/performance/performance-monitoring.js";
import { PerformanceProfiler } from "./shared/performance/performance-profiler.js";
import "./shared/styles/globals.css";
import "@codexly/ui/core/workbench.css";
import { prepareWebviewTestBridge } from "./webview-test-bootstrap.js";

const rootElement = document.querySelector("#root");

if (!(rootElement instanceof HTMLElement)) {
  throw new Error("Missing #root element");
}
const applicationRoot = rootElement;
const windowSurface = new URLSearchParams(window.location.search).get("window");
const appSurface =
  windowSurface === "desktop-pet" || windowSurface === "project-file" ? windowSurface : "main";
document.documentElement.dataset.appSurface = appSurface;
configureDevicePreferences(appPreferenceStorage);
installPerformanceMonitoring(async () => {
  const { nativeClient } = await import("./features/projects/project-query-contracts.js");
  return nativeClient.getPerformanceMetrics();
});
installGlobalDiagnostics(window, recordFrontendDiagnostic);
if (appSurface !== "desktop-pet") window.addEventListener("click", handleExternalLink);
const reactDiagnosticHandlers = createReactDiagnosticHandlers(recordFrontendDiagnostic);

async function initializeAppStorageSafely(): Promise<void> {
  try {
    // 存储故障不应阻断任何窗口启动，本次运行继续使用默认偏好。
    await initializeAppStorage();
  } catch (error) {
    recordInternalWarning("app_storage_initialization_failed", error);
  }
}

async function startApplication(): Promise<void> {
  await prepareWebviewTestBridge();
  if (appSurface === "project-file") {
    const { prepareAuxiliaryWindow } = await import("./app/auxiliary-window-application.js");
    const WindowApplication = await prepareAuxiliaryWindow(initializeAppStorageSafely);
    createRoot(applicationRoot, reactDiagnosticHandlers).render(
      <StrictMode>
        <I18nextProvider i18n={i18n}><WindowApplication /></I18nextProvider>
      </StrictMode>,
    );
    return;
  }
  if (appSurface !== "main") {
    const { DesktopPetWindow } = await import(
      "./features/pets/components/desktop-pet-window.js"
    );
    await initializeAppLanguage();
    createRoot(applicationRoot, reactDiagnosticHandlers).render(
      <StrictMode>
        <I18nextProvider i18n={i18n}>
          <DesktopPetWindow />
        </I18nextProvider>
      </StrictMode>,
    );
    return;
  }
  const [{ App }, { AppProviders }, { initializeThemePreference }] = await Promise.all([
    import("./App.js"),
    import("./app/providers.js"),
    import("@codexly/frontend-core/theme-preference"),
  ]);
  await initializeAppStorageSafely();
  initializeThemePreference();
  await initializeAppLanguage();

  // 应用装配集中在唯一入口，避免功能模块直接控制 React 根节点。
  createRoot(applicationRoot, reactDiagnosticHandlers).render(
    <StrictMode>
      <AppProviders>
        <PerformanceProfiler>
          <App />
        </PerformanceProfiler>
      </AppProviders>
    </StrictMode>,
  );
}

void startApplication().catch((error: unknown) => {
  recordApplicationError(recordFrontendDiagnostic, "application_start_failed", error);
});
