import { expect, test } from "./fixtures/app-shell.js";

test.use({ hasTouch: true, viewport: { width: 320, height: 568 } });

test("keeps mobile split submit accessible and sidebar actions compact @cross-browser", async ({
  page,
}) => {
  await page.goto("/p/codexly/t/task-1");
  const submit = page.getByRole("button", { name: "提交", exact: true });
  const box = await submit.boundingBox();
  if (!box) throw new Error("Missing mobile submit bounds");
  // 分体发送区保留文字与独立菜单入口，在小屏中可见且不越界。
  expect(box.width).toBeGreaterThan(box.height);
  const actions = page.getByRole("group", { name: "发送操作", exact: true });
  await expect(actions.getByRole("button", { name: "更多发送操作" })).toBeVisible();
  const actionsBox = await actions.boundingBox();
  if (!actionsBox) throw new Error("Missing mobile submit action bounds");
  expect(actionsBox.x).toBeGreaterThanOrEqual(0);
  expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(320);
  await page.getByRole("button", { name: "展开项目侧栏" }).tap();
  const create = page.getByRole("button", { name: "在 Codexly 中新建任务", exact: true });
  await expect(create).toHaveCSS("opacity", "1");
  expect((await create.boundingBox())?.width).toBeLessThanOrEqual(32);
});

test("触屏收起项目后保留操作按钮的触摸区域", async ({ page }) => {
  await page.route("**/v1/tasks/activity", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            projectId: "codexly",
            taskId: "task-1",
            taskName: "任务",
            status: "completed",
            requiresApproval: false,
            version: 1,
          },
        ],
      },
    }),
  );
  await page.goto("/p/codexly");
  await page.getByRole("button", { name: "展开项目侧栏" }).tap();
  const toggle = page.getByRole("button", { name: "切换项目 Codexly" });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.tap();
  const status = page
    .getByTestId("project-tree-scroll")
    .getByRole("status", { includeHidden: true, name: "AI 回复已完成" });
  await expect(status).toHaveCount(1);
  await expect(status).toBeHidden();
  await page.getByRole("button", { name: "打开 Codexly 的项目操作菜单" }).tap();
  await expect(page.getByRole("menuitem", { name: "关联新文件夹" })).toBeVisible();
});

test("anchors approval and sandbox menus to mobile triggers @cross-browser", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "更多配置", exact: true }).tap();
  const config = page.getByRole("dialog", { name: "输入配置", exact: true });
  for (const label of ["批准模式", "沙盒模式"]) {
    const trigger = config.getByRole("button", { name: label, exact: true });
    const triggerBox = await trigger.boundingBox();
    if (!triggerBox) throw new Error("Missing selector trigger bounds");
    await trigger.tap();
    const menu = page.getByRole("menu", { name: label, exact: true });
    await expect(menu.getByRole("menuitemradio")).toHaveCount(3);
    const box = await menu.boundingBox();
    if (!box) throw new Error("Missing selector menu bounds");
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(312);
    // 配置弹窗中的菜单允许碰撞翻转，但始终保留在当前可视区域内。
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.y + box.height).toBeLessThanOrEqual(560);
    await menu.getByRole("menuitemradio").last().tap();
    await expect(menu).not.toBeVisible();
    await expect(config).toBeVisible();
  }
});

test("closes mobile sidebar after new and current task navigation @cross-browser", async ({
  page,
}) => {
  await page.goto("/p/codexly/t/task-1");
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const open = page.getByRole("button", { name: "展开项目侧栏" });
  await open.tap();
  await sidebar.locator('a[href="/p/codexly/t/task-1"]').first().tap();
  await expect(sidebar).not.toBeVisible();
  await open.tap();
  await sidebar.getByRole("button", { name: "在 Codexly 中新建任务", exact: true }).tap();
  await expect(page).toHaveURL(/\/p\/codexly$/u);
  await expect(sidebar).not.toBeVisible();
  await open.tap();
  await sidebar.getByRole("button", { name: "在 Codexly 中新建任务", exact: true }).tap();
  await expect(sidebar).not.toBeVisible();
  await open.tap();
  await sidebar.getByRole("link", { name: "新建任务", exact: true }).tap();
  await expect(page).toHaveURL(/\/temporary$/u);
  await expect(sidebar).not.toBeVisible();
});

test("exposes touch actions and keeps narrow composer controls on one row @cross-browser", async ({
  page,
}, testInfo) => {
  await page.goto("/p/codexly/t/task-1");
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("/plan");
  await page.getByRole("option", { name: /计划/u }).tap();
  const mode = page.getByRole("button", { name: "取消计划模式" });
  await expect(mode.locator(".lucide-x")).toHaveCSS("opacity", "1");
  for (const width of [320, 390, 760]) {
    await page.setViewportSize({ width, height: 844 });
    const toolbar = page.locator(".composer-toolbar");
    await expect(page.getByRole("button", { name: /^选择思考量：/u })).toBeVisible();
    const metrics = await toolbar.evaluate((element) => ({
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
      controls: [...element.querySelectorAll("button")]
        .filter(
          (button) =>
            button.getClientRects().length > 0 && getComputedStyle(button).visibility !== "hidden",
        )
        .map((button) => {
          const box = button.getBoundingClientRect();
          return { center: box.y + box.height / 2, width: box.width };
        }),
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.width);
    const centers = metrics.controls.map((control) => control.center);
    expect(centers.length).toBeGreaterThan(1);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    expect(metrics.controls.every((control) => control.width >= 16)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`mobile-${String(width)}.png`) });
  }
  await mode.tap();
  await expect(mode).not.toBeVisible();
  const contextTrigger = page.getByRole("button", { name: /^上下文(?:已使用|用量)/u });
  await contextTrigger.tap();
  await expect(contextTrigger).toHaveAttribute("aria-expanded", "true");
  // 上下文详情为不抢占焦点的 HoverCard，触屏点击仍需展示完整用量。
  await expect(page.locator('[data-slot="hover-card-content"]')).toBeVisible();
  await contextTrigger.tap();
  await expect(contextTrigger).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "展开项目侧栏" }).tap();
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  await expect(sidebar.getByRole("button", { name: "新建任务", exact: true })).toHaveCSS(
    "opacity",
    "1",
  );
  const actions = sidebar.locator(".task-actions").first();
  await expect(actions).toHaveCSS("opacity", "1");
  await actions.tap();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("mobile-sidebar.png") });
});
