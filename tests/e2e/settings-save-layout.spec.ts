import { expect, test } from "./fixtures/app-shell.js";

test("自动保存期间保持内容位置、滚动和组件节点稳定", async ({ page }) => {
  let releaseSave!: () => void;
  const saving = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  await page.route("**/v1/acp/agents/codex/defaults", async (route) => {
    if (route.request().method() === "PATCH") await saving;
    await route.fallback();
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const region = page.getByRole("region", { name: "全局设置" });
  await region.getByRole("button", { name: "ACP", exact: true }).click();
  const panel = region.getByRole("region", { name: "会话默认配置", exact: true });
  const scroll = region.locator('[data-slot="settings-detail-scroll"]');
  const control = region.getByRole("combobox", { name: "审批", exact: true });
  await expect(control).toBeVisible();
  const node = await panel.elementHandle();
  await control.click();
  await page.getByRole("option", { name: /^(never|从不)$/iu }).click();
  // 点击下拉控件可能先滚动面板。记录失焦保存开始前的实际位置。
  const before = await panel.boundingBox();
  const scrollBefore = await scroll.evaluate((element) => element.scrollTop);
  try {
    await region.getByRole("heading", { name: "Codex", exact: true }).click();
    await expect(
      page.locator('[data-slot="toast"]').filter({ hasText: "正在保存…" }),
    ).toBeVisible();
    expect(await node.evaluate((element) => element.isConnected)).toBe(true);
    expect((await panel.boundingBox())?.y).toBe(before?.y);
    expect(await scroll.evaluate((element) => element.scrollTop)).toBe(scrollBefore);
  } finally {
    releaseSave();
  }
  await expect(page.locator('[data-slot="toast"]').filter({ hasText: "正在保存…" })).toHaveCount(0);
  expect(await node.evaluate((element) => element.isConnected)).toBe(true);
  expect((await panel.boundingBox())?.y).toBe(before?.y);
  await expect(control).toHaveText(/never|从不/iu);
});
