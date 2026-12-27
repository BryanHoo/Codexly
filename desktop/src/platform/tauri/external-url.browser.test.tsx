import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { expect, it, vi } from "vitest";
import { render } from "../../../tests/browser/render-component.js";
import { handleExternalLink } from "./external-url.js";

it("新窗口外链只打开一次，已处理的链接和非网页协议不交给系统浏览器", async () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  mockIPC(invoke);
  window.addEventListener("click", handleExternalLink);
  try {
    const url = "https://example.org/docs?tab=1#start";
    await using screen = await render(
      <>
        <a href={url} target="_blank" rel="noreferrer"><span>打开文档</span></a>
        <a href={url} target="_blank" rel="noreferrer" onClick={(event) => event.preventDefault()}>已处理</a>
        <a href="mailto:a@example.org" target="_blank" rel="noreferrer">邮件</a>
      </>,
    );
    await screen.getByText("打开文档").click();
    await screen.getByText("已处理").click();
    await screen.getByText("邮件").click();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("open_external_url", { url });
  } finally {
    window.removeEventListener("click", handleExternalLink);
    clearMocks();
  }
});
