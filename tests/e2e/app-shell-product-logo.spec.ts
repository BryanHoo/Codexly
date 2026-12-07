import { expect, test } from "./fixtures/app-shell.js";

test("左上角品牌 Logo 支持圆角、刷新恢复和移除 @cross-browser", async ({ page }) => {
  await page.goto("/p/codexly");
  const settingsButton = page.getByRole("button", { name: "设置", exact: true });
  const settings = page.getByRole("dialog", { name: "全局设置" });
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const logo = sidebar.locator('img[src^="data:image/png;base64,"]');
  const defaultLogo = sidebar.getByRole("img", { name: "Codexly", exact: true });
  const fileInput = settings.locator('input[type="file"][aria-label="上传 Logo"]');
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 128;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("Could not create the logo fixture");
    context.fillStyle = "#2563eb";
    context.fillRect(0, 0, 256, 128);
    return canvas.toDataURL().slice("data:image/png;base64,".length);
  });

  await settingsButton.click();
  const picker = page.waitForEvent("filechooser");
  await settings.getByRole("button", { name: "上传 Logo", exact: true }).click();
  await (
    await picker
  ).setFiles({
    name: "logo.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });
  await expect(
    page.locator('[data-slot="toast-title"]').filter({ hasText: /^已保存$/u }),
  ).toBeVisible();
  await fileInput.setInputFiles({
    name: "invalid.png",
    mimeType: "image/png",
    buffer: Buffer.from("invalid image"),
  });
  await expect(
    page.getByText("无法读取此图片，请选择 2 MB 以内的 PNG、JPEG 或 WebP 文件。"),
  ).toBeVisible();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(logo).toBeVisible();
  await expect(defaultLogo).toHaveCount(0);
  expect(
    await logo.evaluate((image) => parseFloat(getComputedStyle(image).borderTopLeftRadius)),
  ).toBeGreaterThan(0);
  await expect
    .poll(() => logo.evaluate((element) => (element as HTMLImageElement).naturalWidth))
    .toBe(128);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: "展开项目侧栏", exact: true }).click();
  await expect(logo).toBeVisible();
  const bounds = await logo.boundingBox();
  expect(bounds?.x).toBeLessThan(32);
  await settingsButton.click();
  await settings.getByRole("button", { name: "移除 Logo", exact: true }).click();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(logo).toHaveCount(0);
  await expect(defaultLogo).toBeVisible();
});
