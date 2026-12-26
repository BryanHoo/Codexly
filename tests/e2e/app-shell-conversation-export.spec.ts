import { readFile } from "node:fs/promises";
import { expect, test } from "./fixtures/app-shell.js";

for (const mobile of [false, true]) {
  test(`导出完整 JSON 对话 ${mobile ? "窄屏" : "宽屏"} @cross-browser`, async ({ page }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    await page.route("**/v1/projects/codexly/tasks/task-1?export=conversation", (route) =>
      route.fulfill({
        json: {
          format: "codexly-conversation",
          version: 1,
          task: { id: "task-1", projectId: "codexly" },
          turns: [
            { id: "old" },
            { id: "new", items: [{ text: "你好 🐈\n```ts\nconst n = 1;\n```" }] },
          ],
        },
      }),
    );
    await page.goto("/p/codexly");
    if (mobile) await page.getByRole("button", { name: "展开项目侧栏" }).click();
    await page
      .getByRole("link", { name: /构建 macOS 工作台/u })
      .first()
      .hover();
    await page.getByRole("button", { name: "打开 构建 macOS 工作台 的操作菜单" }).first().click();
    const waiting = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "导出对话记录", exact: true }).click();
    const download = await waiting;
    expect(download.suggestedFilename()).toMatch(/^codexly-conversation-.*\.json$/u);
    const archive: unknown = JSON.parse(await readFile(await download.path(), "utf8"));
    expect(archive).toMatchObject({
      format: "codexly-conversation",
      version: 1,
      task: { id: "task-1", projectId: "codexly" },
      turns: [{ id: "old" }, { id: "new", items: [{ text: "你好 🐈\n```ts\nconst n = 1;\n```" }] }],
    });
  });
}

test("导出中禁止重复执行，失败后允许重试", async ({ page }) => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  let calls = 0;
  await page.route("**/v1/projects/codexly/tasks/task-1?export=conversation", async (route) => {
    calls++;
    if (calls === 1) {
      await promise;
      await route.fulfill({
        status: 503,
        json: { code: "INTERNAL_ERROR", message: "offline", retryable: true },
      });
    } else await route.fulfill({ json: { format: "codexly-conversation", version: 1, turns: [] } });
  });
  await page.goto("/p/codexly");
  await page
    .getByRole("link", { name: /构建 macOS 工作台/u })
    .first()
    .hover();
  await page.getByRole("button", { name: "打开 构建 macOS 工作台 的操作菜单" }).first().click();
  await page.getByRole("menuitem", { name: "导出对话记录", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "正在导出…" })).toBeDisabled();
  await expect.poll(() => calls).toBe(1);
  resolve(undefined);
  await expect(page.getByText("对话记录导出失败，请重试。", { exact: true })).toBeVisible();
  const waiting = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "导出对话记录", exact: true }).click();
  await waiting;
  expect(calls).toBe(2);
});
