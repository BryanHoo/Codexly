function copyWithSelection(text: string): void {
  if (typeof document === "undefined") {
    throw new Error("Clipboard access is unavailable. Use HTTPS or allow clipboard access.");
  }
  const body = document.body as HTMLElement | null;
  const legacyDocument: { execCommand?: (command: string) => boolean } = document;
  const execCommand = legacyDocument.execCommand?.bind(document);
  if (!body || typeof execCommand !== "function") {
    throw new Error("Clipboard access is unavailable. Use HTTPS or allow clipboard access.");
  }
  const activeElement: (Element & { focus?: (options: FocusOptions) => void }) | null =
    document.activeElement;
  const selection = document.getSelection();
  const ranges: Range[] = [];
  for (let index = 0; selection && index < selection.rangeCount; index++) {
    ranges.push(selection.getRangeAt(index).cloneRange());
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.tabIndex = -1;
  textarea.setAttribute("aria-hidden", "true");
  // HTTP 部署可能没有 Clipboard API；可选中的屏外文本仍可在点击手势内复制。
  Object.assign(textarea.style, { position: "fixed", left: "-9999px", top: "0", fontSize: "16px" });
  body.append(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    if (!execCommand("copy"))
      throw new Error("Unable to copy text. Allow clipboard access or use HTTPS.");
  } finally {
    textarea.remove();
    activeElement?.focus?.({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

function isWindowsWebKit(browser: { platform?: string; userAgent?: string } | undefined): boolean {
  const userAgent = browser?.userAgent ?? "";
  return (
    browser?.platform === "Win32" &&
    /\bVersion\/[\d.]+ Safari\//u.test(userAgent) &&
    !/\b(?:Chrome|Chromium)\//u.test(userAgent)
  );
}

let nativeWriter: ((text: string) => Promise<void>) | undefined;

// 仅具有系统剪贴板权限的窗口注入。普通页面与辅助窗口继续遵守浏览器的手势和授权限制。
export function configureClipboardWriter(writer: typeof nativeWriter): void {
  nativeWriter = writer;
}

export async function writeClipboardText(text: string): Promise<void> {
  if (nativeWriter) return nativeWriter(text);
  // DOM 类型将这些接口声明为必填，但非安全上下文或受限 WebView 实际可能不提供。
  const browserNavigator = globalThis.navigator as
    | { clipboard?: Partial<Pick<Clipboard, "writeText">>; platform?: string; userAgent?: string }
    | undefined;
  // Windows WebKit 可能报告写入成功，但系统粘贴仍读到上一条内容。
  if (isWindowsWebKit(browserNavigator)) {
    copyWithSelection(text);
    return;
  }
  const clipboard = browserNavigator?.clipboard;
  if (typeof clipboard?.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return;
    } catch (error) {
      // 授权或 WebView 限制也可能拒绝现代接口；两种方式都失败时保留原始错误。
      try {
        copyWithSelection(text);
        return;
      } catch {
        throw error;
      }
    }
  }
  copyWithSelection(text);
}

export async function writeDeferredClipboardText(text: Promise<string>): Promise<void> {
  if (nativeWriter) return nativeWriter(await text);
  const { clipboard } = navigator as { clipboard?: Clipboard };
  // shortcut: Windows WebKit 27.2 异步写入可能静默失败，升级后确认实际可读回再移除兼容分支。
  if (isWindowsWebKit(navigator)) {
    copyWithSelection(await text);
    return;
  }
  if (typeof clipboard?.write === "function" && typeof ClipboardItem === "function") {
    // 写入可能在浏览器订阅数据之前被拒绝，保留原文本 Promise 作为错误来源。
    void text.catch(() => undefined);
    try {
      // 点击期间发起写入，以纯文本交付异步结果，保留浏览器要求的用户手势。
      await clipboard.write([new ClipboardItem({ "text/plain": text })]);
      return;
    } catch {
      // 受限 WebView 和权限不足时沿用普通文本的复制路径。
    }
  }
  await writeClipboardText(await text);
}
