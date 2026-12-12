import { expect, test } from "./fixtures/app-shell.js";

test("入口脚本加载失败后可重新加载原项目 @cross-browser", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/assets/*.js", (route) => route.abort());
  await page.goto("/p/codexly?source=recovery");
  const reload = page.getByRole("link", { name: "重新加载", exact: true });
  await expect(reload).toBeVisible({ timeout: 10_000 });

  await page.unroute("**/assets/*.js");
  await reload.click();
  await expect(page.getByTestId("app-root")).toBeVisible();
  await expect(page).toHaveURL(/\/p\/codexly\?source=recovery$/u);
  await expect(reload).toBeHidden();
});
