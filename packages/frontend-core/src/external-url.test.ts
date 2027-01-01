import { afterEach, expect, it, vi } from "vitest";
import { configureExternalUrlOpener, openExternalUrl } from "./external-url.js";

afterEach(() => {
  configureExternalUrlOpener(undefined);
  vi.unstubAllGlobals();
});

it("授权链接先统一校验，原生打开失败时不再从 WebView 打开", async () => {
  const open = vi.fn();
  vi.stubGlobal("window", { open });
  const native = vi.fn().mockRejectedValue(new Error("denied"));
  configureExternalUrlOpener(native);
  for (const url of [
    "file:///private",
    "https://name:secret@example.com/",
    "javascript:alert(1)",
  ]) {
    await expect(openExternalUrl(url)).rejects.toThrow("Invalid external URL");
  }
  expect(native).not.toHaveBeenCalled();
  await expect(openExternalUrl("https://example.com/")).rejects.toThrow("denied");
  expect(open).not.toHaveBeenCalled();
});
