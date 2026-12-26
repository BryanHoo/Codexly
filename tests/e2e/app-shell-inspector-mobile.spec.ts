import { useGroupedFileChanges } from "./fixtures/conversation-display.js";
import { expect, test } from "./fixtures/app-shell.js";

test.describe.configure({ mode: "serial" });

test("keeps the compact mobile workbench inside the dynamic viewport @cross-browser", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/p/codexly/t/task-1");

  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    "content",
    "width=device-width, initial-scale=1, viewport-fit=cover",
  );

  const composer = page.getByRole("region", { name: "消息编辑器" });
  const messageContent = page.locator("[data-conversation-content]").first();
  const header = page.locator(".workbench-pane-header");
  const expand = header.getByRole("button", { name: "展开上下文面板" });
  await expect(expand).toBeVisible();
  await expect(page.getByRole("group", { name: "运行环境" })).toBeHidden();
  await expect(header.getByRole("button", { name: "选择打开方式" })).toBeHidden();
  await expect(messageContent).toBeVisible();
  // 正文应使用对称内边距，让对话和通栏输入框对齐。
  expect(
    await messageContent.evaluate((element) => {
      const { paddingLeft, paddingRight } = getComputedStyle(element);
      return paddingLeft === paddingRight;
    }),
  ).toBe(true);
  // InputGroup 同时承载正文和工具栏；只测量需要保持单行的操作工具栏。
  const composerFooter = composer.locator(".composer-toolbar");
  const modelSelector = page.getByRole("button", { name: /^选择模型：/u });
  const reasoningSelector = page.getByRole("button", { name: /^选择思考量：/u });
  const composerControls = [
    page.getByRole("button", { name: "添加图片或文件" }),
    page.getByRole("button", { name: "更多配置", exact: true }),
    modelSelector,
    reasoningSelector,
    page.getByRole("button", { name: "提交", exact: true }),
  ];
  const touchButtons = [
    page.getByRole("button", { name: "展开项目侧栏" }),
    page.getByRole("button", { name: "展开上下文面板" }),
    page.getByRole("button", { name: "添加图片或文件" }),
    page.getByRole("button", { name: "提交", exact: true }),
  ];
  const touchControls = [
    ...touchButtons,
    ...composerControls.slice(1, 4),
    page.getByRole("button", { name: "更多发送操作", exact: true }),
  ];

  // 最窄支持宽度必须同时保证页面边界、Composer 内部布局和触控尺寸。
  const composerMetrics = await composerFooter.evaluate((element) => ({
    children: [...element.children].map((child) => ({
      height: child.getBoundingClientRect().height,
      width: child.getBoundingClientRect().width,
    })),
    clientHeight: element.clientHeight,
    clientWidth: element.clientWidth,
    scrollHeight: element.scrollHeight,
    scrollWidth: element.scrollWidth,
  }));
  expect(composerMetrics.scrollWidth, JSON.stringify(composerMetrics)).toBeLessThanOrEqual(
    composerMetrics.clientWidth,
  );
  expect(composerMetrics.scrollHeight, JSON.stringify(composerMetrics)).toBeLessThanOrEqual(
    composerMetrics.clientHeight,
  );

  const controlBoxes = await Promise.all(touchControls.map((control) => control.boundingBox()));
  for (const box of controlBoxes) {
    expect(box).not.toBeNull();
    expect(box?.height).toBeGreaterThanOrEqual(24);
  }
  for (const control of touchButtons) {
    await expect(control).toHaveAttribute("data-size", /.+/u);
    await expect(control).toHaveAttribute("data-variant", /.+/u);
  }
  const composerControlBoxes = await Promise.all(
    composerControls.map((control) => control.boundingBox()),
  );
  const centers = composerControlBoxes.map((box) => (box?.y ?? 0) + (box?.height ?? 0) / 2);
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
  expect((await composerFooter.boundingBox())?.height).toBeLessThanOrEqual(52);

  await composerControls[1]?.click();
  const config = page.getByRole("dialog", { name: "输入配置", exact: true });
  await expect(config.getByRole("button", { name: "批准模式", exact: true })).toBeVisible();
  await expect(config.getByRole("button", { name: "沙盒模式", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await composerControls[2]?.click();
  const mobileModelMenu = page.getByRole("menu", { name: "选择模型" });
  await expect(mobileModelMenu.getByRole("menuitemradio")).toHaveCount(2);
  await expect(mobileModelMenu).not.toContainText("适合复杂编码任务");
  const mobileModelMenuBox = await mobileModelMenu.boundingBox();
  expect(mobileModelMenuBox).not.toBeNull();
  expect(mobileModelMenuBox?.x ?? -1).toBeGreaterThanOrEqual(8);
  expect((mobileModelMenuBox?.x ?? 0) + (mobileModelMenuBox?.width ?? 0)).toBeLessThanOrEqual(312);
  expect(mobileModelMenuBox?.y ?? -1).toBeGreaterThanOrEqual(8);
  expect((mobileModelMenuBox?.y ?? 0) + (mobileModelMenuBox?.height ?? 0)).toBeLessThanOrEqual(560);
  expect(mobileModelMenuBox?.width).toBeLessThanOrEqual(160);
  await mobileModelMenu.getByRole("menuitemradio", { name: "GPT-5.6 Terra" }).click();
  await expect(mobileModelMenu).not.toBeVisible();
  await expect(modelSelector).toHaveAccessibleName("选择模型：GPT-5.6 Terra");
  await expect(reasoningSelector).toHaveAccessibleName("选择思考量：medium");
  await reasoningSelector.click();
  await expect(
    page.getByRole("menu", { name: "选择思考量" }).getByRole("menuitemradio"),
  ).toHaveCount(2);
  await page.keyboard.press("Escape");

  await expand.click();
  const inspector = page.getByRole("complementary", { name: "运行环境" });
  await expect(inspector).toBeVisible();
  for (const label of ["项目", "上下文", "变更", "历史"]) {
    const tab = inspector.getByRole("tab", { name: label, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
  }
  const inspectorClose = inspector.getByRole("button", { name: "关闭上下文面板" });
  expect((await inspectorClose.boundingBox())?.height).toBeGreaterThanOrEqual(24);
  await inspectorClose.click();
  await expect(inspector).not.toBeVisible();
  await expect(expand).toBeFocused();

  expect(
    await page.evaluate(() => ({
      bodyHeight: document.body.getBoundingClientRect().height,
      documentHeight: document.documentElement.scrollHeight,
      documentWidth: document.documentElement.scrollWidth,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
    })),
  ).toEqual({
    bodyHeight: 568,
    documentHeight: 568,
    documentWidth: 320,
    viewportHeight: 568,
    viewportWidth: 320,
  });
});

test("dims the mobile inspector backdrop and dismisses on outside click @cross-browser", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/p/codexly/t/task-1");
  const expand = page.getByRole("button", { name: "展开上下文面板" });
  const inspector = page.getByRole("complementary", { name: "运行环境" });
  const scrim = page.locator(".workbench-inspector-scrim");

  await expand.click();
  await expect(inspector).toBeVisible();
  await expect(scrim).toHaveCSS("background-color", "rgba(23, 23, 23, 0.32)");
  // 点击顶栏以下的抽屉外区域，覆盖此前只有顶栏能接收点击的情况。
  await scrim.click({ position: { x: 16, y: 420 } });
  await expect(inspector).toBeHidden();
  await expect(expand).toBeFocused();

  await expand.click();
  await expect(inspector).toHaveCSS("box-shadow", "none");
});

test("slides the right drawer and fades its backdrop in both directions @cross-browser", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/p/codexly/t/task-1");
  const composer = page.getByRole("textbox", { name: "任务输入" });
  await expect(composer).toBeVisible();
  const observations = await composer.evaluateHandle((input) => {
    const shell = input.closest('.workbench-shell[data-embedded="false"]');
    if (!shell) throw new Error("Missing workbench shell");
    const composerLeft = input.getBoundingClientRect().left;
    const result = { transitions: [] as string[], composerShift: 0 };
    // 回弹会在动画结束前自行复位，必须记录过渡中的输入框位移。
    shell.addEventListener("scroll", () => {
      result.composerShift = Math.max(
        result.composerShift,
        Math.abs(input.getBoundingClientRect().left - composerLeft),
      );
    });
    document.addEventListener("transitionrun", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const isDrawer = target.matches(".workbench-inspector") && event.propertyName === "transform";
      const isBackdrop =
        target.matches(".workbench-inspector-scrim") && event.propertyName === "opacity";
      if (isDrawer || isBackdrop) {
        const open =
          target.closest(".workbench-shell")?.getAttribute("data-inspector-open") === "true";
        result.transitions.push(`${event.propertyName}:${String(open)}`);
      }
    });
    return result;
  });
  const expand = page.getByRole("button", { name: "展开上下文面板" });
  const inspector = page.locator(".workbench-inspector");
  await expand.click();
  await expect
    .poll(async () => (await observations.jsonValue()).transitions)
    .toEqual(expect.arrayContaining(["transform:true", "opacity:true"]));

  // 等右栏稳定后点击遮罩，验证关闭时仍有出场动画并最终卸载。
  await expect(inspector).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  expect((await observations.jsonValue()).composerShift).toBe(0);
  await page.mouse.click(16, 420);
  await expect
    .poll(async () => (await observations.jsonValue()).transitions)
    .toEqual(expect.arrayContaining(["transform:false", "opacity:false"]));
  await expect(inspector).toHaveCount(0);
  await expect(expand).toBeFocused();

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expand.click();
  await expect(inspector).toHaveCSS("transition-duration", "0s");
  await page.mouse.click(16, 420);
  await expect(inspector).toHaveCount(0);
});

test("keeps the mobile Diff preview and review dialog inside the viewport", async ({ page }) => {
  await useGroupedFileChanges(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/p/codexly/t/task-1");

  await page
    .getByRole("button", { name: /打开 Diff/u })
    .first()
    .click();
  const diffSurface = page
    .locator("[data-document-workspace]")
    .getByRole("region")
    .filter({ has: page.locator(".file-diff-renderer") });
  await expect(
    page.locator("[data-document-workspace]").getByRole("tab", { name: "Diff: package.json" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(diffSurface.locator(".file-diff-renderer")).toBeVisible();
  expect(await diffSurface.evaluate((surface) => surface.scrollWidth <= surface.clientWidth)).toBe(
    true,
  );
  await page
    .locator(".document-workspace-tab[data-active=true] .document-workspace-tab-close")
    .click();

  await page
    .getByRole("region", { name: /本次修改了 \d+ 个文件/u })
    .getByRole("button", { name: "审核", exact: true })
    .click();
  const reviewPanel = page
    .locator("[data-document-workspace]")
    .getByRole("tabpanel", { name: "文件审核" });
  const reviewContent = reviewPanel.getByRole("region", { name: "审核文件内容" });
  const reviewNavigation = reviewPanel.getByRole("complementary", { name: "变更文件导航" });
  await expect(reviewPanel.locator(".file-diff-renderer")).toBeVisible();
  await expect(reviewNavigation).not.toBeVisible();

  const collapsedDialogBox = await reviewPanel.boundingBox();
  const collapsedContentBox = await reviewContent.boundingBox();
  expect(collapsedDialogBox).not.toBeNull();
  expect(collapsedContentBox?.width).toBe(collapsedDialogBox?.width);

  const expandNavigation = reviewPanel.getByRole("button", { name: "展开变更文件导航" });
  expect((await expandNavigation.boundingBox())?.height).toBeGreaterThanOrEqual(24);
  await expandNavigation.click();
  await expect(reviewNavigation).toBeVisible();
  const [expandedDialogBox, expandedContentBox, navigationBox] = await Promise.all([
    reviewPanel.boundingBox(),
    reviewContent.boundingBox(),
    reviewNavigation.boundingBox(),
  ]);
  expect(expandedContentBox?.width).toBe(expandedDialogBox?.width);
  expect(navigationBox?.x).toBeGreaterThan(expandedContentBox?.x ?? 0);
  expect((navigationBox?.x ?? 0) + (navigationBox?.width ?? 0)).toBeLessThanOrEqual(
    (expandedDialogBox?.x ?? 0) + (expandedDialogBox?.width ?? 0),
  );

  await reviewPanel.getByRole("button", { name: "收起变更文件导航" }).click();
  await expect(reviewNavigation).not.toBeVisible();
});

test("closes open workbench panels when the window becomes narrow", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/p/codexly/t/task-1");

  await expect(page.getByRole("complementary", { name: "项目侧栏" })).toBeVisible();
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await expect(page.getByRole("complementary", { name: "运行环境" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });

  await expect(page.getByRole("complementary", { name: "项目侧栏" })).not.toBeVisible();
  await expect(page.getByRole("complementary", { name: "运行环境" })).not.toBeVisible();
});

test("renders a route-level not-found state", async ({ page }) => {
  await page.goto("/missing-route");

  await expect(page.getByRole("heading", { name: "页面不存在" })).toBeVisible();
  await expect(page.getByRole("link", { name: "返回工作台" })).toHaveAttribute("href", "/");
});
