import {
  expect,
  taskSnapshot,
  taskSnapshotResponse,
  taskSnapshotRoute,
  test,
} from "./fixtures/app-shell.js";

for (const width of [390, 1600]) {
  test.describe(`Markdown 表格 ${String(width)}`, () => {
    test.use({ hasTouch: width === 390 });
    test("按输入设备显示菜单并展开宽表格", async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const text =
        "方案对比\n\n| 功能 | 适用场景 | 建议 |\n| --- | --- | --- |\n| 对话引用 | 参考其他会话中的方案和结论 | 优先实现 |\n| 表格增强 | 复制 Markdown、展开宽表格 | 优先实现 |";
      await page.route(taskSnapshotRoute("task-1"), (route) =>
        route.fulfill({
          json: {
            ...taskSnapshotResponse,
            snapshot: {
              ...taskSnapshot,
              turns: [
                {
                  ...taskSnapshot.turns[0],
                  items: [{ id: "table", type: "message", role: "assistant", text }],
                },
              ],
            },
          },
        }),
      );
      await page.goto("/p/codexly/t/task-1");
      const table = page.locator('[data-streamdown="table"]');
      const actions = page.locator(".message-table-actions");
      await expect(table).toBeVisible();
      if (width > 390) {
        await expect(actions).toHaveCSS("opacity", "0");
        await table.hover();
      }
      await expect(actions).toHaveCSS("opacity", "1");
      const initial = await table.evaluate((el) => el.clientWidth);
      await actions.click();
      await page.getByRole("menuitem", { name: "最大化宽度" }).click();

      await expect.poll(() => table.evaluate((el) => el.clientWidth)).toBeGreaterThan(initial);

      await expect(page.getByRole("menu")).toBeHidden();
      await expect(actions).toBeInViewport();
    });
  });
}
