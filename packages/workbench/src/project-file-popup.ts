import { createProjectFileOpener } from "@codexly/ui/core/project-file-popup";

type FileWindow = Readonly<{
  open: (url: URL) => void;
  close: () => void;
  registerCloseGuard: (requestClose: (close: () => void) => void) => Promise<() => void>;
}>;

// 窗口和关闭确认由宿主提供。路径校验、任务授权、文件读写仍通过同一 SDK。
export let nativeFileWindow: FileWindow | undefined;

export function configureProjectFileWindow(adapter: FileWindow | undefined) {
  nativeFileWindow = adapter;
}

export const openProjectFileInNewWindow = createProjectFileOpener((url) => {
  if (nativeFileWindow) {
    nativeFileWindow.open(url);
    return;
  }
  // 命名窗口配合明确尺寸，避免浏览器把仅含 popup 提示的请求降级为新标签页。
  window.open(
    url.href,
    "codexly-project-file-popup",
    "popup,width=1100,height=800,resizable=yes,scrollbars=yes",
  );
});
