import { createProjectFileOpener } from "@codexly/ui/core/project-file-popup";
import { invoke } from "../../platform/tauri/native-invoke.js";
import { recordFrontendDiagnostic } from "../../platform/tauri/diagnostics.js";

export const openProjectFileInNewWindow = createProjectFileOpener((parsedUrl) => {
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
});
