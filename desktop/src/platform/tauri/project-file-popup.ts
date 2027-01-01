import { getCurrentWindow } from "@tauri-apps/api/window";
import { registerTextEditorCloseGuard } from "./text-editor-close-guard.js";
import { invoke } from "./native-invoke.js";
import { recordApplicationError } from "@codexly/frontend-core/application-diagnostics";
import { recordFrontendDiagnostic } from "./diagnostics.js";

function openProjectFileWindow(parsedUrl: URL) {
  parsedUrl.searchParams.set("window", "project-file");
  const route = `${parsedUrl.pathname.replace(/^\/+/u, "")}${parsedUrl.search}`;
  // Tauri WebView 不处理浏览器 popup，统一由受限原生命令创建独立窗口。
  void invoke<void>("open_project_file_window", { route }).catch((error: unknown) => {
    recordApplicationError(recordFrontendDiagnostic, "project_file_window_open_failed", error);
  });
}

export const projectFileWindow = {
  open: openProjectFileWindow,
  close: () => { void getCurrentWindow().close(); },
  registerCloseGuard: registerTextEditorCloseGuard,
};
