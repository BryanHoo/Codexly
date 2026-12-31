import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "../../../tests/browser/render-component.js";
import { Toaster } from "@codexly/ui/core/toaster";
import { AcpModelSelector } from "@codexly/ui/core/acp-model-selector";
import { toast } from "@codexly/ui/core/notifications";
import { SettingsSaveFeedbackProvider, SettingsSaveStatus } from "@codexly/ui/core/settings-save-status";
import { useState } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { TauriApplicationClient } from "../../platform/tauri/application-client.js";
import "../../shared/styles/globals.css";

afterEach(() => toast.dismiss());

it("模型加载失败时直接说明目录缺失，并保留重试入口", async () => {
  const run = vi.fn();
  await using _screen = await render(
    <>
      <Toaster />
      <AcpModelSelector
        engine="codex"
        options={[]}
        onSelect={vi.fn()}
        disabled
        error={new Error("CODEX_HOME_MISSING")}
        retry={{ label: "重新检测", run }}
      />
    </>,
  );
  for (const width of [320, 1280]) {
    await page.viewport(width, 800);
    await expect.element(page.getByText(/找不到配置目录.*\.codex/u)).toBeVisible();
    const card = document.querySelector<HTMLElement>('[data-slot="toast"]')!;
    expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  }
  await page.getByRole("button", { name: "重新检测", exact: true }).click();
  expect(run).toHaveBeenCalledOnce();
});

it("共享 SDK 的并发容量错误共用一条通用通知", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ code:"ACP_PROJECT_CAPACITY",message:"Project runtime full",retryable:true }));
  const frame=new Uint8Array(bytes.length+2);
  new DataView(frame.buffer).setUint16(0,503);
  frame.set(bytes,2);
  mockIPC(() => frame.buffer);
  try {
    await using _rendered1 = await render(<Toaster />);
    const client = new TauriApplicationClient();
    const requests = [client.readTask("p","a"),client.readTask("p","b")];
    const results = await Promise.allSettled(requests);
    expect(results).toMatchObject([
      { status: "rejected", reason: { code: "ACP_PROJECT_CAPACITY" } },
      { status: "rejected", reason: { code: "ACP_PROJECT_CAPACITY" } },
    ]);
    await expect.element(page.getByText(/ACP 项目运行时已达上限/u)).toBeVisible();
    expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(1);
  } finally {
    clearMocks();
  }
});

it("官方 Toast 在底部堆叠，宽窄屏均不溢出并支持展开与独立关闭", async () => {
  await using _rendered2 = await render(<Toaster containerAriaLabel="通知" closeButtonAriaLabel="关闭通知" />);
  for (const width of [1280, 320]) {
    await page.viewport(width, 800);
    for (const message of ["服务请求失败：401 Unauthorized", "正在重新连接本地服务…", "服务配置已保存"]) toast.info(message, { duration: 0 });
    await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length).toBe(3);
    const front = document.querySelector<HTMLElement>('[data-slot="toast"]')!;
    await expect.poll(() => Math.round(front.getBoundingClientRect().bottom)).toBeLessThanOrEqual(784);
    expect(front.getBoundingClientRect().top).toBeGreaterThan(500);
    await page.getByText("服务配置已保存", { exact: true }).hover();
    await expect.poll(() => document.querySelectorAll('[data-slot="toast"][data-expanded]').length).toBe(3);
    await expect.poll(() => {
      const cards = [...document.querySelectorAll<HTMLElement>('[data-slot="toast"]')];
      const boxes = cards.map(card => card.getBoundingClientRect());
      return boxes.every(box => box.x >= 0 && box.right <= width) && boxes[0]!.top > boxes[1]!.bottom && boxes[1]!.top > boxes[2]!.bottom;
    }).toBe(true);
    await page.getByRole("button", { name: "关闭通知" }).first().click();
    await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length).toBe(2);
    toast.close();
    await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length).toBe(0);
  }
  await page.viewport(1440, 900);
});

it("同一业务 ID 更新原通知，长文本可换行且原生操作按钮只执行一次", async () => {
  await page.viewport(320, 800);
  const retry = vi.fn();
  await using _rendered3 = await render(<Toaster />);
  toast.info("保存中…", { id: "save", duration: 0 });
  toast.error("保存失败" + "很长的错误内容".repeat(20), { id: "save", duration: 0, action: { label: "重试", onClick: retry } });
  await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length).toBe(1);
  const card = document.querySelector<HTMLElement>('[data-slot="toast"]')!;
  expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(320);
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  await page.getByRole("dialog").hover();
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(() => retry.mock.calls.length).toBe(1);
  await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length).toBe(0);
  await page.viewport(1440, 900);
});

it("设置输入过程中暂缓保存结果，失焦后仅通过通用通知反馈且自动过期", async () => {
  const retry = vi.fn();
  function Settings() {
    const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
    return <SettingsSaveFeedbackProvider>
      <input aria-label="测试输入" onChange={() => { setStatus("saving"); queueMicrotask(() => setStatus("saved")); }} />
      <button type="button" data-save-state={status} onClick={() => setStatus("error")}>模拟失败</button>
      <SettingsSaveStatus status={status} labels={{ saving: "保存中…", saved: "已保存", saveError: "保存失败，请重试", retry: "重试" }} onRetry={retry} />
    </SettingsSaveFeedbackProvider>;
  }
  await using screen = await render(<><Toaster /><Settings /></>);
  await screen.getByRole("textbox", { name: "测试输入" }).fill("连续编辑");
  await expect.element(screen.getByRole("button", { name: "模拟失败" })).toHaveAttribute("data-save-state", "saved");
  await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length).toBe(0);
  screen.getByRole("textbox").element().blur();
  await expect.element(page.getByText("已保存", { exact: true })).toBeVisible();
  expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(1);
  await screen.getByRole("textbox").hover();
  await expect.poll(() => document.querySelectorAll('[data-slot="toast"]').length, { timeout: 3500 }).toBe(0);
  await screen.getByRole("button", { name: "模拟失败" }).click();
  await expect.element(page.getByRole("dialog")).toHaveTextContent("保存失败，请重试重试");
  await page.getByRole("dialog").hover();
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(() => retry.mock.calls.length).toBe(1);
});

it("失败通知关闭后，返回保护仍重新提供重试入口", async () => {
  const back = vi.fn();
  const retry = vi.fn();
  await using _rendered4 = await render(<><Toaster /><SettingsSaveFeedbackProvider onBack={back}>
    {(requestBack) => <>
      <button type="button" onClick={requestBack}>返回</button>
      <SettingsSaveStatus status="error" labels={{ saving: "保存中…", saved: "已保存", saveError: "保存失败，请重试", retry: "重试" }} onRetry={retry} />
    </>}
  </SettingsSaveFeedbackProvider></>);
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").hover();
  await page.getByRole("button", { name: "关闭通知" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "返回", exact: true }).click();
  expect(back).not.toHaveBeenCalled();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").hover();
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(() => retry.mock.calls.length).toBe(1);
});
