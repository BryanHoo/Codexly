import { chooseBrowserAttachment } from "./fixtures/app-shell-request.js";
import { readFile } from "node:fs/promises";
import { expect, test, LAN_PAIRING_CODE } from "./fixtures/lan-access.js";

test("移动页面离开两分钟后接续长回复，另一页面持续渲染，历史记录可下载报告", async ({
  page: desktop,
  browser,
  lanServerUrl,
}) => {
  test.setTimeout(180_000);

  const mobile = await browser.newContext({
    baseURL: lanServerUrl,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  try {
    const phone = await mobile.newPage();
    const path = "/p/codexly/t/task-realtime";
    await Promise.all([desktop.goto(path), phone.goto(path)]);
    for (const page of [desktop, phone]) {
      await page.getByRole("textbox", { name: "访问密码" }).fill(LAN_PAIRING_CODE);
      await page.getByRole("button", { name: "配对" }).click();
      await expect(page.getByText("ACP 历史回复", { exact: true })).toBeVisible();
    }
    const prompt = desktop.getByRole("textbox", { name: "任务输入" });
    await prompt.fill("迁移验收长回复");
    await expect(desktop.getByRole("button", { name: "提交", exact: true })).toBeEnabled();
    await prompt.press("Enter");
    for (const page of [desktop, phone])
      await expect(page.getByText("章节 0", { exact: true })).toBeVisible();
    await phone.goto("about:blank");
    // 用真实时间覆盖页面被系统回收后的冷恢复，另一客户端继续订阅。
    const away = Date.now();
    await expect(desktop.getByText("章节 60", { exact: true })).toBeVisible({ timeout: 75000 });
    await expect(desktop.getByText("章节 125", { exact: true })).toBeVisible({ timeout: 75000 });
    expect(Date.now() - away).toBeGreaterThanOrEqual(120_000);
    await phone.goto(path);
    await expect(phone.locator("body")).toContainText("const value = 121;");
    await expect(phone.getByRole("button", { name: "停止" })).toBeVisible();
    for (const page of [desktop, phone]) {
      const report = page.locator('[data-file-reference="true"]');
      await expect(report).toContainText("验收报告.txt", {
        timeout: 25000,
      });
      // 长回复只挂载可见分块。选中整条消息触发跨分块回填，逐段验证离线前后的内容和顺序。
      const response = page.locator("[data-conversation-anchor]").filter({ has: report });
      await response.evaluate((node) => window.getSelection()?.selectAllChildren(node));
      await expect(response.locator("pre code")).toHaveText(
        Array.from({ length: 135 }, (_, index) => `const value = ${String(index)};`),
      );
    }
    await desktop.reload();
    await desktop.locator('[data-file-reference="true"]').click({ button: "right" });
    const pending = desktop.waitForEvent("download");
    await desktop.getByRole("menuitem", { name: "下载文件" }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe("验收报告.txt");
    expect(await readFile(await download.path(), "utf8")).toBe("完整报告\n");
  } finally {
    await mobile.close();
  }
});

test("弱网上传响应丢失后恢复草稿，重试只发送一份附件", async ({ page }) => {
  await page.goto("/p/codexly/t/task-realtime");
  await page.getByRole("textbox", { name: "访问密码" }).fill(LAN_PAIRING_CODE);
  await page.getByRole("button", { name: "配对" }).click();
  const prompt = page.getByRole("textbox", { name: "任务输入" });
  const buffer = Buffer.from("附件完整正文\n".repeat(1024));
  await chooseBrowserAttachment(page, "file", {
    buffer,
    name: "弱网资料.txt",
    mimeType: "text/plain",
  });
  await prompt.fill("带附件继续");
  // 让 Rust 完成落盘，仅丢弃第一次响应，覆盖客户端无法判断上传结果的情况。
  const uploads = "**/v1/projects/codexly/attachments/file";
  let original: unknown;
  await page.route(
    uploads,
    async (route) => {
      const accepted = await route.fetch();
      expect(accepted.status()).toBe(201);
      original = await accepted.json();
      await route.abort("connectionreset");
    },
    { times: 1 },
  );
  // 会话恢复期间已能编辑草稿和添加附件，但提交仍不可用，此时按回车不会发起上传。
  const submit = page.getByRole("button", { name: "提交", exact: true });
  await expect(submit).toBeEnabled();
  const failure = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/attachments/file"));
  await prompt.press("Enter");
  await failure;
  await expect(prompt).toHaveAttribute("data-serialized-value", "带附件继续");
  await expect(page.getByText("弱网资料.txt", { exact: true })).toBeVisible();
  await expect(submit).toBeEnabled();
  const retry = page.waitForResponse(uploads);
  await prompt.press("Enter");
  expect(await (await retry).json()).toEqual(original);
  await expect(page.getByText("流式回复完成", { exact: true })).toBeVisible();
  await expect(page.getByText("弱网资料.txt", { exact: true })).toHaveCount(1);
});

test("新任务通过 Codex 工作区预览加载原生命令并提交首条消息", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/p/codexly");
  await page.getByRole("textbox", { name: "访问密码" }).fill(LAN_PAIRING_CODE);
  await page.getByRole("button", { name: "配对" }).click();
  const prompt = page.getByRole("textbox", { name: "任务输入" });
  await prompt.fill("/review-comm");
  await expect(page.getByRole("option", { name: /\/review-commit/u })).toBeVisible();
  await prompt.fill("/goal");
  await expect(page.getByRole("option", { name: /\/goal/u })).toBeVisible();
  await prompt.press("Enter");
  await expect(prompt).toHaveAttribute("data-serialized-value", "/goal ");
  await page.keyboard.insertText("核对项目");
  await prompt.press("Enter");
  await expect(page.getByText("流式回复完成", { exact: true })).toBeVisible();
});
