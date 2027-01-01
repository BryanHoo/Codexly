import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configureClipboardWriter,
  writeClipboardText,
  writeDeferredClipboardText,
} from "./clipboard.js";

afterEach(() => {
  vi.unstubAllGlobals();
  configureClipboardWriter(undefined);
});

it("已授权原生窗口的异步和直接复制共用一次写入，拒绝时不再重试其他通道", async () => {
  const writeText = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const native = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("denied"));
  configureClipboardWriter(native);
  await writeDeferredClipboardText(Promise.resolve("session"));
  await expect(writeClipboardText("markdown")).rejects.toThrow("denied");
  expect(native.mock.calls).toEqual([["session"], ["markdown"]]);
  expect(writeText).not.toHaveBeenCalled();
});

it("在文本就绪前发起剪贴板写入，并以纯文本交付异步结果", async () => {
  const { promise, resolve } = Promise.withResolvers<string>();
  const ClipboardItem = vi.fn(function (data: Record<string, Promise<string>>) {
    return { data };
  });
  const write = vi.fn(async (items: { data: Record<string, Promise<string>> }[]) => {
    expect(await items[0]?.data["text/plain"]).toBe("会话 ID");
  });
  vi.stubGlobal("ClipboardItem", ClipboardItem);
  vi.stubGlobal("navigator", { clipboard: { write } });

  const copied = writeDeferredClipboardText(promise);
  expect(write).toHaveBeenCalledOnce();
  expect(ClipboardItem).toHaveBeenCalledExactlyOnceWith({ "text/plain": promise });
  resolve("会话 ID");
  await expect(copied).resolves.toBeUndefined();
});

function setupSelectionCopy(result = true) {
  const textarea = {
    value: "",
    style: {},
    setAttribute: vi.fn(),
    focus: vi.fn(),
    select: vi.fn(),
    setSelectionRange: vi.fn(),
    remove: vi.fn(),
  };
  const range = {};
  const selection = {
    rangeCount: 1,
    getRangeAt: vi.fn(() => ({ cloneRange: () => range })),
    removeAllRanges: vi.fn(),
    addRange: vi.fn(),
  };
  const focus = vi.fn();
  const execCommand = vi.fn(() => result);
  const append = vi.fn();
  vi.stubGlobal("document", {
    body: { append },
    activeElement: { focus },
    getSelection: () => selection,
    createElement: vi.fn(() => textarea),
    execCommand,
  });
  return { textarea, selection, range, focus, execCommand, append };
}

it("Windows WebKit 的异步写入可能静默失败，读取 ID 后使用选区复制", async () => {
  const write = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", {
    clipboard: { write },
    platform: "Win32",
    userAgent: "Mozilla/5.0 AppleWebKit/605.1.15 Version/27.2 Safari/605.1.15",
  });
  vi.stubGlobal(
    "ClipboardItem",
    vi.fn(function () {
      return {};
    }),
  );
  const { textarea, execCommand } = setupSelectionCopy();
  await writeDeferredClipboardText(Promise.resolve("native-session-id"));
  expect(write).not.toHaveBeenCalled();
  expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
  expect(textarea.value).toBe("native-session-id");
});

describe("writeClipboardText", () => {
  it("Windows WebKit 直接把包含附件的消息文本写入系统剪贴板", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {
      clipboard: { writeText },
      platform: "Win32",
      userAgent: "Mozilla/5.0 AppleWebKit/605.1.15 Version/27.2 Safari/605.1.15",
    });
    const { textarea, execCommand } = setupSelectionCopy();
    const message = "Codexly message v1\n{}";
    await writeClipboardText(message);
    expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
    expect(textarea.value).toBe(message);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("优先使用现代接口且保留原始文本，不创建临时元素", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { append } = setupSelectionCopy();
    const text = "# 标题\n\n**重点**\n";
    await writeClipboardText(text);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(append).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { clipboard: {} }])(
    "API 缺失时同步执行降级复制：%j",
    async (navigator) => {
      vi.stubGlobal("navigator", navigator);
      const { textarea, execCommand, focus, selection, range } = setupSelectionCopy();
      const text = "  first\nsecond\n";
      const copied = writeClipboardText(text);
      // 降级路径不能等待异步任务后才复制，以保留当前点击的用户手势。
      expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
      await expect(copied).resolves.toBeUndefined();
      expect(textarea.value).toBe(text);
      expect(textarea.setSelectionRange).toHaveBeenCalledWith(0, text.length);
      expect(textarea.remove).toHaveBeenCalledOnce();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(selection.addRange).toHaveBeenCalledWith(range);
    },
  );

  it("现代接口被拒绝时尝试降级复制", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const { execCommand } = setupSelectionCopy();
    await expect(writeClipboardText("text")).resolves.toBeUndefined();
    expect(execCommand).toHaveBeenCalledOnce();
  });

  it("降级复制返回 false 时报错并清理临时元素", async () => {
    vi.stubGlobal("navigator", {});
    const { textarea, focus } = setupSelectionCopy(false);
    await expect(writeClipboardText("text")).rejects.toThrow("Unable to copy text");
    expect(textarea.remove).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
  });

  it("降级复制抛错时仍恢复选区和焦点", async () => {
    vi.stubGlobal("navigator", {});
    const { textarea, execCommand, focus, selection, range } = setupSelectionCopy();
    execCommand.mockImplementation(() => {
      throw new Error("copy failed");
    });
    await expect(writeClipboardText("text")).rejects.toThrow("copy failed");
    expect(textarea.remove).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(selection.addRange).toHaveBeenCalledWith(range);
  });

  it("两种复制方式都失败时保留现代接口的错误", async () => {
    const error = new Error("permission denied");
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(error) } });
    setupSelectionCopy(false);
    await expect(writeClipboardText("text")).rejects.toBe(error);
  });

  it("无 DOM 环境下返回明确的异步错误", async () => {
    vi.stubGlobal("navigator", undefined);
    vi.stubGlobal("document", undefined);
    await expect(writeClipboardText("text")).rejects.toThrow("Clipboard access is unavailable");
  });
});
