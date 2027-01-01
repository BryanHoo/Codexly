import { createProjectFileOpener } from "@codexly/ui/core/project-file-popup";

let openNativeWindow: ((url: URL) => void) | undefined;

export function configureProjectFileOpener(opener: typeof openNativeWindow) {
  openNativeWindow = opener;
}

export const openProjectFileInNewWindow = createProjectFileOpener((url) => {
  if (openNativeWindow) {
    openNativeWindow(url);
    return;
  }
  // 命名窗口配合明确尺寸，避免浏览器把仅含 popup 提示的请求降级为新标签页。
  window.open(
    url.href,
    "codexly-project-file-popup",
    "popup,width=1100,height=800,resizable=yes,scrollbars=yes",
  );
});
