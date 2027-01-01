import { getCurrentWindow } from "@tauri-apps/api/window";
import { registerTextEditorCloseGuard } from "./text-editor-close-guard.js";
import { invoke } from "./native-invoke.js";
import { recordFrontendDiagnostic } from "./diagnostics.js";

function openProjectFileWindow(parsedUrl: URL) {
  parsedUrl.searchParams.set("window", "project-file");
  const route = `${parsedUrl.pathname.replace(/^\/+/u, "")}${parsedUrl.search}`;
  // Tauri WebView 不处理浏览器 popup，统一由受限原生命令创建独立窗口。
  void invoke<void>("open_project_file_window", { route }).catch((error: unknown) => {
    recordFrontendDiagnostic({
      context: {},
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "project_file_window_open_failed",
      level: "error",
      stack: error instanceof Error ? (error.stack ?? null) : null,
    });
  });
}

export const projectFileWindow = {
  open: openProjectFileWindow,
  close: () => { void getCurrentWindow().close(); },
  registerCloseGuard: registerTextEditorCloseGuard,
};
