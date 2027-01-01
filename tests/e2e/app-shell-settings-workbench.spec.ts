import { selectComposerSetting } from "./fixtures/composer-settings.js";
import {
  projects,
  taskSnapshotRoute,
  expect,
  taskSnapshot,
  taskSnapshotResponse,
  tasks as fixtureTasks,
  test,
} from "./fixtures/app-shell.js";
import {
  expectComposerSelection,
  getComposerModelSelector,
  selectComposerModel,
  selectComposerReasoning,
} from "./app-shell-settings-navigation.test-support.js";

test.describe.configure({ mode: "serial" });

test("项目或任务 ID 与看板或定时页面同名时仍打开任务时间线", async ({ page }) => {
  await page.route("**/v1/projects", (route) =>
    route.fulfill({
      json: {
        data: [...projects, { ...projects[0], id: "board", name: "board" }],
        nextCursor: null,
      },
    }),
  );
  await page.goto("/p/board");
  await expect(page.getByRole("main", { name: "任务时间线" })).toBeVisible();
  for (const id of ["board", "scheduled"]) {
    await page.route(taskSnapshotRoute(id), (route) =>
      route.fulfill({
        json: { ...taskSnapshotResponse, snapshot: { ...taskSnapshot, id, title: `任务 ${id}` } },
      }),
    );
    await page.goto(`/p/codexly/t/${id}`);
    await expect(page.getByRole("main", { name: "任务时间线" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "任务输入" })).toBeEnabled();
  }
});

test("renders the AI workbench landmarks with an enabled composer", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();

  const main = page.getByRole("main", { name: "任务时间线" });
  const inspector = page.getByRole("complementary", { name: "运行环境" });
  await expect(page.getByRole("complementary", { name: "项目侧栏" })).toBeVisible();
  await expect(main).toBeVisible();
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole("heading", { name: "运行环境" })).toHaveCount(0);
  await expect(inspector.getByRole("tab", { name: "项目" })).toBeVisible();
  await expect(inspector.getByRole("tab", { name: "上下文" })).toBeVisible();
  await expect(page.getByRole("region", { name: "消息编辑器" })).toBeVisible();
  const prompt = page.getByRole("textbox", { name: "任务输入" });
  const approvalSelect = page.getByRole("button", { name: "批准模式" });
  const modelSelector = getComposerModelSelector(page);
  await expect(prompt).toBeEnabled();
  await expect(approvalSelect).toHaveAttribute("value", "on-request");
  await expect(approvalSelect).toHaveAttribute("aria-haspopup", "menu");
  await expect(modelSelector).toHaveAttribute("data-slot", "composer-model-selector");
  await expectComposerSelection(page, "GPT-5.6 Sol", "high");
  const composerForm = page.getByRole("region", { name: "消息编辑器" }).locator("form");
  const composerControls = [
    prompt,
    page.getByRole("button", { name: "添加图片或文件" }),
    approvalSelect,
    modelSelector,
  ];
  for (const control of composerControls) {
    await control.focus();
    // 内部控件不重复绘制主色焦点框，焦点状态统一由 Composer 外框表达。
    await expect(control).toHaveCSS("outline-style", "none");
    await expect(composerForm).toHaveCSS("border-color", "rgb(0, 106, 255)");
  }
  await expect(page.getByText("本地", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { exact: true, name: "提交" })).toBeDisabled();
  await prompt.fill("继续当前任务");
  await expect(page.getByRole("button", { exact: true, name: "提交" })).toBeEnabled();
  await expect(main.locator("header").getByText("Codexly", { exact: true })).toHaveCount(0);
  await expect(page.getByText("本地离线", { exact: true })).toHaveCount(0);
  const projectPathButton = page.getByRole("button", { name: "在系统文件夹中打开" });
  await expect(projectPathButton).toHaveText("/workspace/Codexly");
  const projectPathSizing = await projectPathButton.evaluate((element) => ({
    buttonWidth: element.getBoundingClientRect().width,
    footerWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
  }));
  expect(projectPathSizing.buttonWidth / projectPathSizing.footerWidth).toBeLessThan(0.51);
  await expect(projectPathButton).toHaveCSS("height", "24px");
  await expect(projectPathButton).toHaveCSS("font-size", "10px");
  const projectPathIcon = projectPathButton.locator("svg");
  await expect(projectPathIcon).toHaveCSS("height", "12px");
  await expect(projectPathIcon).toHaveCSS("width", "12px");
  const restingProjectPathBackground = await projectPathButton.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await projectPathButton.hover();
  await expect
    .poll(() => projectPathButton.evaluate((element) => getComputedStyle(element).backgroundColor))
    .not.toBe(restingProjectPathBackground);
  await expect(page.getByRole("tooltip")).toHaveText("在系统文件夹中打开");
  const openProjectRequest = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === "/v1/projects/codexly/open" &&
      request.method() === "POST",
  );
  await projectPathButton.click();
  expect((await openProjectRequest).postDataJSON()).toEqual({ appId: "finder" });
  const contextUsageButton = page.getByRole("button", { name: "上下文已使用 13%" });
  await expect(contextUsageButton).toBeVisible();
  const contextUsagePercentage = contextUsageButton.getByText("13%", { exact: true });
  const contextUsageRing = contextUsageButton.locator("svg");
  await expect(contextUsagePercentage).toBeVisible();
  await expect(contextUsageRing.locator("circle")).toHaveCount(2);
  expect(
    await contextUsagePercentage.evaluate((element) => element.getBoundingClientRect().right),
  ).toBeLessThanOrEqual(
    await contextUsageRing.evaluate((element) => element.getBoundingClientRect().left),
  );
  await expect(contextUsageButton).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  // 新版上下文详情为 HoverCard，点击仍支持触屏，Escape 关闭。
  await contextUsageButton.click();
  const contextUsageDialog = page.locator(
    '[data-slot="hover-card-content"][aria-label="上下文已使用 13%"]',
  );
  await expect(contextUsageDialog).toContainText("13% 上下文已使用");
  await expect(contextUsageDialog).toContainText("25K / 200K tokens");
  await page.keyboard.press("Escape");
  await expect(contextUsageDialog).not.toBeVisible();
  await expect(inspector.getByRole("button", { name: "关闭上下文面板" })).toBeHidden();
  await expect(page.getByText("工作台界面已按统一的 项目 Agent 组件 结构重新组织。")).toBeVisible();
});

test("renders task sources in the context inspector", async ({ page }) => {
  const contextSkills = Array.from({ length: 6 }, (_, index) => ({
    description: `Skill description ${String(index + 1)}`,
    displayName: `Skill ${String(index + 1)}`,
    id: `skill-${String(index + 1)}`,
    name: `skill-${String(index + 1)}`,
    scope: "system",
  }));
  await page.route("**/v1/projects/codexly/skills", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: { data: contextSkills, nextCursor: null },
    });
  });
  await page.route(taskSnapshotRoute("task-1"), async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: {
        ...taskSnapshotResponse,
        snapshot: {
          ...taskSnapshotResponse.snapshot,
          turns: taskSnapshot.turns.map((turn) => ({
            ...turn,
            items: turn.items.map((item) =>
              item.id === "message-1"
                ? {
                    ...item,
                    skills: contextSkills.map((skill) => ({ name: skill.name })),
                  }
                : item,
            ),
          })),
        },
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();

  const inspector = page.getByRole("complementary", { name: "运行环境" });
  await inspector.getByRole("tab", { name: "上下文" }).click();
  const sources = inspector.getByRole("region", { name: "来源" });

  await expect(inspector.getByRole("region", { name: "环境" })).toHaveCount(0);
  await expect(inspector.getByText("gpt-5.6-sol", { exact: true })).toHaveCount(0);
  await expect(inspector.getByText("工作区可写", { exact: true })).toHaveCount(0);
  await expect(inspector.getByText("feat/review-targets", { exact: true })).toHaveCount(0);
  await expect(sources.getByText("Skill 5", { exact: true })).toBeVisible();
  await expect(sources.getByText("Skill 6", { exact: true })).toHaveCount(0);
  const firstSourceRow = sources.getByText("Skill 1", { exact: true });
  await firstSourceRow.hover();
  const sourceTooltip = page.getByRole("tooltip");
  await expect(sourceTooltip).toHaveText("Skill description 1");
  await expect
    .poll(async () => {
      const [rowBox, tooltipBox] = await Promise.all([
        firstSourceRow.boundingBox(),
        sourceTooltip.boundingBox(),
      ]);
      return rowBox !== null && tooltipBox !== null && tooltipBox.y < rowBox.y;
    })
    .toBe(true);
  await sources.getByRole("button", { name: "显示更多" }).click();
  await expect(sources.getByText("Skill 6", { exact: true })).toBeVisible();
  await expect(sources.getByText("项目目录", { exact: true })).toHaveCount(0);
  await expect(inspector.getByText("This Mac", { exact: true })).toHaveCount(0);
  await expect(inspector.getByText("项目 Agent 组件", { exact: true })).toHaveCount(0);
  await expect(inspector.getByRole("button", { name: "添加来源" })).toHaveCount(0);
  await inspector.getByRole("tab", { name: "项目" }).click();
  await inspector.getByRole("button", { name: "提交 1 个未提交变更" }).click();
  await expect(inspector.getByRole("tab", { name: "变更" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("opens message images in a preview dialog @cross-browser", async ({ context, page }) => {
  await page.route(taskSnapshotRoute("task-1"), async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: {
        ...taskSnapshotResponse,
        snapshot: {
          ...taskSnapshotResponse.snapshot,
          turns: taskSnapshot.turns.map((turn) => ({
            ...turn,
            items: turn.items.map((item) =>
              item.id === "message-1"
                ? {
                    ...item,
                    attachments: [
                      {
                        id: "history-dir/image-1",
                        kind: "image",
                        mediaType: "image/png",
                        name: "diagram.png",
                        size: 70000,
                      },
                    ],
                    skills: [],
                    text: "阅读并理解项目",
                  }
                : item,
            ),
          })),
        },
      },
    });
  });
  await page.route("**/attachments/history-dir%2Fimage-1*", async (route) => {
    await route.fulfill({
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
      contentType: "image/png",
    });
  });
  await page.setViewportSize({ height: 844, width: 390 });
  await page.goto("/p/codexly/t/task-1");

  const userMessage = page.locator('[data-slot="message"][data-role="user"]').first();
  const attachment = userMessage.locator('[data-message-attachment="image"]');
  const textBubble = userMessage.locator('[data-message-text="true"]');
  await expect(attachment).toBeVisible();
  // 先以真实阅读滚动解除底部跟随，避免首载 Markdown 完成布局时移走旧消息里的图片。
  const viewport = page.locator('[data-slot="message-scroller-viewport"]');
  await viewport.hover();
  await expect
    .poll(async () => {
      const scrollTop = await viewport.evaluate((element) => element.scrollTop);
      if (scrollTop > 0) await page.mouse.wheel(0, -10_000);
      return scrollTop;
    })
    .toBe(0);
  await expect(attachment).toHaveCSS("border-radius", "8px");
  await expect(attachment).toHaveCSS("height", "160px");
  await expect(attachment).toHaveCSS("width", "160px");
  await expect(userMessage.getByText("diagram.png", { exact: true })).toHaveCount(0);

  const attachmentBounds = await attachment.boundingBox();
  const textBounds = await textBubble.boundingBox();
  expect(attachmentBounds).not.toBeNull();
  expect(textBounds).not.toBeNull();
  expect(attachmentBounds?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(textBounds?.y ?? 0);
  expect((attachmentBounds?.x ?? 0) + (attachmentBounds?.width ?? 0)).toBeLessThanOrEqual(390);

  await expect(attachment.getByRole("img")).toHaveAttribute("src", /[?]thumbnail=1$/u);
  await attachment.click();
  const imagePreview = page.getByRole("dialog", { name: "diagram.png" });
  await expect(imagePreview).toBeVisible();
  const original = /attachments\/history-dir%2Fimage-1$/u;
  await expect(imagePreview.getByRole("img")).toHaveAttribute("src", original);
  await expect(imagePreview.getByRole("link", { name: "下载附件 diagram.png" })).toHaveAttribute(
    "href",
    original,
  );
  // 右键必须直接命中图片，浏览器才会提供复制图片和图片另存为。
  await imagePreview.getByRole("img", { name: "diagram.png" }).click({ button: "right" });
  expect(context.pages()).toHaveLength(1);
  await imagePreview.getByRole("button", { name: "关闭图片预览" }).click();
  await expect(imagePreview).toHaveCount(0);
});

for (const width of [390, 1280]) {
  test.describe(`project sidebar at ${String(width)}px`, () => {
    test.use({ hasTouch: width === 390, viewport: { width, height: 844 } });
    test("keeps pagination on the left and collapse on the right @cross-browser", async ({
      page,
    }) => {
      await page.routeWebSocket("**/v1/projects/codexly/events?*", () => undefined);
      await page.route("**/v1/projects/codexly/tasks?*", async (route) => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        if (cursor === "7") {
          const data = fixtureTasks.slice(6, 7).map((task) => ({ ...task, id: "last-page-task" }));
          await route.fulfill({ json: { data, nextCursor: null } });
          return;
        }
        if (cursor !== "5") {
          await route.fallback();
          return;
        }
        // 第二页仍有下一页，防止「收起」只能在分页耗尽时出现。
        await route.fulfill({ json: { data: fixtureTasks.slice(5, 7), nextCursor: "7" } });
      });
      await page.goto("/p/codexly/t/task-1");
      if (width === 390) {
        await page.getByRole("button", { name: "展开项目侧栏", exact: true }).tap();
      }

      const group = page.getByRole("button", { name: "切换项目 Codexly" }).locator("xpath=../..");
      const tasks = group.getByRole("link");
      const showMore = group.getByRole("button", { name: "显示更多", exact: true });
      const exhausted = group.getByRole("button", { name: "没有更多", exact: true });
      const collapse = group.getByRole("button", { name: "收起", exact: true });
      const actions = collapse.or(showMore).first().locator("..");
      const activateAt = async (fraction: number) => {
        // 点击按钮文案以外的位置，按整行坐标验证实际命中区域。
        const position = await actions.evaluate((row, fraction) => {
          return { x: Math.floor(row.clientWidth * fraction), y: row.clientHeight / 2 };
        }, fraction);
        if (width === 390) await actions.tap({ position });
        else await actions.click({ position });
      };

      await expect(tasks).toHaveCount(5);
      await activateAt(0.48);
      await expect(tasks).toHaveCount(7);
      await expect(showMore).toBeEnabled();
      // 新版 Chromium 将 Flex 对齐方向序列化为 flow-start / flow-end。
      await expect(showMore).toHaveCSS("justify-content", /^(?:flex-|flow-)?start$/u);
      await expect(collapse).toHaveCSS("justify-content", /^(?:flex-|flow-)?end$/u);
      await expect(collapse).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(collapse).toHaveCSS("height", "24px");
      await expect(showMore).toHaveCSS("height", "24px");
      await expect(collapse).not.toBeFocused();
      await activateAt(0.48);
      await expect(tasks).toHaveCount(8);
      await expect(exhausted).toBeDisabled();
      await activateAt(0.48);
      await expect(tasks).toHaveCount(8);
      if (width === 390) {
        await activateAt(0.52);
        await expect(showMore).not.toBeFocused();
      } else {
        // 先用 Tab 进入键盘导航模式，再定位按钮，兼容浏览器各自的默认 Tab 顺序。
        await page.keyboard.press("Tab");
        await collapse.focus();
        await page.keyboard.press("Enter");
        await expect(showMore).toBeFocused();
        await expect(showMore.and(page.locator(":focus-visible"))).toHaveCSS(
          "outline-width",
          "1px",
        );
      }
      await expect(tasks).toHaveCount(5);
      await expect(showMore).toBeInViewport();
      await activateAt(0.48);
      await expect(tasks).toHaveCount(8);
      await expect(exhausted).toBeDisabled();
      await activateAt(0.9);
      await expect(tasks).toHaveCount(5);
    });
  });
}

test("keeps Projects fixed and manages task actions from the compact tree", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");

  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const projectsHeading = sidebar.getByRole("heading", { name: "项目" });
  const projectTree = page.getByTestId("project-tree-scroll");
  const projectGroup = sidebar
    .getByRole("button", { name: "切换项目 Codexly" })
    .locator("xpath=../..");

  await expect(projectsHeading).toBeVisible();
  const headingY = (await projectsHeading.boundingBox())?.y;
  await projectTree.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  expect((await projectsHeading.boundingBox())?.y).toBe(headingY);

  await expect(projectGroup.getByRole("link")).toHaveCount(5);
  const showMoreButton = projectGroup.getByRole("button", { name: "显示更多" });
  await showMoreButton.click();
  await expect(projectGroup.getByRole("link")).toHaveCount(7);

  const inputTask = projectGroup.getByRole("link", { name: /优化输入框交互/u });
  const inputTaskBox = await inputTask.boundingBox();
  const inputTaskAgeBox = await inputTask.locator(".task-age").boundingBox();
  expect(inputTaskBox).not.toBeNull();
  expect(inputTaskAgeBox).not.toBeNull();
  if (inputTaskBox === null || inputTaskAgeBox === null) {
    throw new Error("Task 时间布局缺失");
  }
  expect
    .soft(
      Math.abs(inputTaskBox.x + inputTaskBox.width - (inputTaskAgeBox.x + inputTaskAgeBox.width)),
    )
    .toBeLessThanOrEqual(10);
  await inputTask.hover();
  await projectGroup.getByRole("button", { name: "打开 优化输入框交互 的操作菜单" }).click();
  await page.getByRole("menuitem", { name: "固定" }).click();
  const pinnedSection = sidebar.getByRole("region", { name: "已固定", exact: true });
  // 快捷区按可用高度限制预览数量；新增固定任务应从完整列表验证，不依赖窗口高度或排序。
  await pinnedSection.getByRole("button", { name: "已固定：查看全部 3 项", exact: true }).click();
  const pinnedList = page.getByRole("dialog", { name: "已固定：查看全部 3 项", exact: true });
  const pinnedInputTask = pinnedList.getByRole("link", { name: /优化输入框交互/u });
  await expect(pinnedInputTask).toBeVisible();
  await pinnedInputTask.hover();
  const pinnedMenuTrigger = pinnedList.getByRole("button", {
    name: "打开 优化输入框交互 的操作菜单",
  });
  await pinnedMenuTrigger.click();
  const pinnedMenu = page.getByRole("menu", { name: "优化输入框交互 的任务操作" });
  await expect(pinnedMenu).toBeVisible();
  const pinnedMenuTriggerBox = await pinnedMenuTrigger.boundingBox();
  const pinnedMenuBox = await pinnedMenu.boundingBox();
  expect(pinnedMenuTriggerBox).not.toBeNull();
  expect(pinnedMenuBox).not.toBeNull();
  if (pinnedMenuTriggerBox === null || pinnedMenuBox === null) {
    throw new Error("Pinned Task 菜单布局缺失");
  }
  expect.soft(Math.abs(pinnedMenuBox.x - pinnedMenuTriggerBox.x)).toBeLessThanOrEqual(1);
  await pinnedMenu.getByRole("menuitem", { name: "重命名" }).click();
  await page.getByRole("textbox", { name: "任务名称" }).fill("优化侧栏任务操作");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(projectGroup.getByText("优化侧栏任务操作", { exact: true })).toBeVisible();

  const activeTask = projectGroup.getByRole("link", { name: /构建 macOS 工作台/u });
  await activeTask.hover();
  await projectGroup.getByRole("button", { name: "打开 构建 macOS 工作台 的操作菜单" }).click();
  await page.getByRole("menuitem", { name: "归档" }).click();
  await expect(page).toHaveURL(/\/p\/codexly$/u);
  await expect(projectGroup.getByText("构建 macOS 工作台", { exact: true })).toHaveCount(0);
});

test("permanently deletes the active task only after confirmation", async ({ page }) => {
  let deleteRequests = 0;
  page.on("request", (request) => {
    if (
      request.method() === "DELETE" &&
      new URL(request.url()).pathname === "/v1/projects/codexly/tasks/task-1"
    ) {
      deleteRequests += 1;
    }
  });
  await page.goto("/p/codexly/t/task-1");

  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const projectGroup = sidebar
    .getByRole("button", { name: "切换项目 Codexly" })
    .locator("xpath=../..");
  const activeTask = projectGroup.getByRole("link", { name: /构建 macOS 工作台/u });
  await activeTask.hover();
  await projectGroup.getByRole("button", { name: "打开 构建 macOS 工作台 的操作菜单" }).click();
  await page.getByRole("menuitem", { name: "永久删除" }).click();

  const confirmation = page.getByRole("dialog", { name: "永久删除任务" });
  await expect(confirmation).toContainText("构建 macOS 工作台");
  expect(deleteRequests).toBe(0);
  await confirmation.getByRole("button", { name: "永久删除" }).click();

  await expect(page).toHaveURL(/\/p\/codexly$/u);
  await expect(projectGroup.getByText("构建 macOS 工作台", { exact: true })).toHaveCount(0);
  expect(deleteRequests).toBe(1);
});

test("标题在另一个窗口变更时保留当前输入并提示核对", async ({ page }) => {
  let request: unknown;
  await page.route("**/v1/projects/codexly/tasks/task-1/rename", async (route) => {
    request = route.request().postDataJSON();
    await route.fulfill({
      status: 409,
      json: { code: "TASK_TITLE_CHANGED", message: "Task title changed", retryable: false },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page
    .getByRole("main", { name: "任务时间线" })
    .getByRole("button", { name: "重命名任务 构建 macOS 工作台" })
    .click();
  const name = page
    .getByRole("dialog", { name: "重命名任务" })
    .getByRole("textbox", { name: "任务名称" });
  await name.fill("我的标题");
  await name.press("Enter");
  await expect(page.getByText(/任务标题已在其他窗口更新/u).first()).toBeVisible();
  expect(request).toEqual({ title: "我的标题", expectedTitle: "构建 macOS 工作台" });
  await expect(name).toHaveValue("我的标题");
  await expect(name).toBeEnabled();
});

test("renames the active task from the center title @cross-browser", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");

  const main = page.getByRole("main", { name: "任务时间线" });
  await main.getByRole("button", { name: "重命名任务 构建 macOS 工作台" }).click();

  const dialog = page.getByRole("dialog", { name: "重命名任务" });
  const name = dialog.getByRole("textbox", { name: "任务名称" });
  await expect(name).toBeFocused();
  await expect
    .poll(() =>
      name.evaluate((input: HTMLInputElement) =>
        input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0),
      ),
    )
    .toBe("构建 macOS 工作台");
  await page.keyboard.insertText("  重命名中栏任务  ");
  await name.press("Enter");

  await expect(main.getByRole("heading", { name: "重命名中栏任务" })).toBeVisible();
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  await expect(sidebar.getByRole("link", { name: /重命名中栏任务/u }).first()).toBeVisible();
  await sidebar.getByRole("button", { name: /^已固定：查看全部 /u }).click();
  await expect(
    page
      .getByRole("dialog", { name: /^已固定：查看全部 /u })
      .getByRole("link", { name: /重命名中栏任务/u }),
  ).toBeVisible();
});

test("restores task settings after a page refresh", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");

  const approvalSelect = page.getByRole("button", { name: "批准模式" });
  await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith("/tasks/task-1/settings-and-defaults") && response.ok(),
    ),
    selectComposerModel(page, "GPT-5.6 Terra"),
  ]);
  await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith("/tasks/task-1/settings-and-defaults") && response.ok(),
    ),
    selectComposerReasoning(page, "low"),
  ]);
  await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith("/tasks/task-1/settings-and-defaults") && response.ok(),
    ),
    selectComposerSetting(approvalSelect, "auto-review"),
  ]);

  await page.reload();

  await expectComposerSelection(page, "GPT-5.6 Terra", "low");
  await expect(page.getByRole("button", { name: "批准模式" })).toHaveAttribute(
    "value",
    "auto-review",
  );
});

test("restores the project's complete last task configuration", async ({ page }) => {
  await page.goto("/p/codexly");

  const approvalSelect = page.getByRole("button", { name: "批准模式" });
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/defaults") && response.ok()),
    selectComposerModel(page, "GPT-5.6 Terra"),
  ]);
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/defaults") && response.ok()),
    selectComposerReasoning(page, "low"),
  ]);
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/defaults") && response.ok()),
    selectComposerSetting(approvalSelect, "never"),
  ]);

  await page.reload();

  await expectComposerSelection(page, "GPT-5.6 Terra", "low");
  await expect(page.getByRole("button", { name: "批准模式" })).toHaveAttribute("value", "never");
});
