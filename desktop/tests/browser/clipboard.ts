import { onTestFinished, vi } from "vitest";

// Windows WebKit 通过选区复制。记录两种方式实际交给浏览器的文本，不写系统剪贴板。
export function captureClipboardWrites() {
  const copied = vi.fn<(text: string) => void>();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockImplementation((text) => {
    copied(text);
    return Promise.resolve();
  });
  const selection = vi.spyOn(document, "execCommand").mockImplementation((command) => {
    const field = document.activeElement;
    if (command !== "copy" || !(field instanceof HTMLTextAreaElement)) return false;
    copied(field.value.slice(field.selectionStart, field.selectionEnd));
    return true;
  });
  onTestFinished(() => {
    selection.mockRestore();
    write.mockRestore();
  });
  return copied;
}
