import {
  taskSnapshotRoute,
  expect,
  parseRequestRecord,
  taskSnapshot,
  taskSnapshotResponse,
  test,
} from "./fixtures/app-shell.js";

test.describe.configure({ mode: "serial" });

test("项目文件夹操作支持重命名和删除且不修改磁盘目录", async ({ page }) => {
  await page.goto("/p/codexly");
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const projectMenuTrigger = sidebar.getByRole("button", {
    name: "打开 Codexly 的项目操作菜单",
  });
  const addTaskButton = sidebar.getByRole("button", { name: "在 Codexly 中新建任务" });
  const [menuTriggerBounds, addTaskBounds] = await Promise.all([
    projectMenuTrigger.boundingBox(),
    addTaskButton.boundingBox(),
  ]);
  if (menuTriggerBounds === null || addTaskBounds === null) {
    throw new Error("Project action buttons are not visible");
  }
  expect(menuTriggerBounds.x).toBeLessThan(addTaskBounds.x);

  await projectMenuTrigger.click();
  const projectMenu = page.getByRole("menu", { name: "Codexly 的项目操作" });
  await expect(projectMenu.getByRole("menuitem")).toHaveCount(3);
  await expect(projectMenu.getByRole("menuitem").allTextContents()).resolves.toEqual([
    "重命名",
    "已归档",
    "删除",
  ]);
  await projectMenu.getByRole("menuitem", { name: "重命名" }).click();
  const renameDialog = page.getByRole("dialog", { name: "重命名项目" });
  await expect(renameDialog).toContainText("不会修改磁盘上的文件夹名称");
  await renameDialog.getByRole("textbox", { name: "项目名称" }).fill("本地工作台");
  const renameRequestPromise = page.waitForRequest(
    (request) =>
      request.url().endsWith("/v1/projects/codexly/rename") && request.method() === "POST",
  );
  const renameResponsePromise = page.waitForResponse((response) =>
    response.url().endsWith("/v1/projects/codexly/rename"),
  );
  await renameDialog.getByRole("button", { name: "保存" }).click();
  const [renameRequest, renameResponse] = await Promise.all([
    renameRequestPromise,
    renameResponsePromise,
  ]);
  expect(parseRequestRecord(renameRequest.postData())).toEqual({ name: "本地工作台" });
  expect(renameRequest.headers()["idempotency-key"]).toBeTruthy();
  await expect(renameResponse.json()).resolves.toMatchObject({
    project: { name: "本地工作台", roots: [{ path: "/workspace/Codexly" }] },
  });
  await expect(sidebar.getByRole("button", { name: "切换项目 本地工作台" })).toBeVisible();
  await expect(page).toHaveURL(/\/p\/codexly$/u);

  await sidebar.getByRole("button", { name: "打开 本地工作台 的项目操作菜单" }).click();
  await page
    .getByRole("menu", { name: "本地工作台 的项目操作" })
    .getByRole("menuitem", { name: "删除" })
    .click();
  const removeDialog = page.getByRole("dialog", { name: "移除项目" });
  await expect(removeDialog).toContainText("磁盘上的文件夹和文件会保留");
  const removeRequestPromise = page.waitForRequest((request) =>
    request.url().endsWith("/v1/projects/codexly/remove"),
  );
  await removeDialog.getByRole("button", { name: "删除" }).click();
  const removeRequest = await removeRequestPromise;
  expect(removeRequest.headers()["idempotency-key"]).toBeTruthy();
  await expect(page).toHaveURL(/\/p\/superwork$/u);
  await expect(sidebar.getByRole("button", { name: "切换项目 本地工作台" })).toHaveCount(0);

  await sidebar.getByRole("button", { name: "打开 superwork 的项目操作菜单" }).click();
  await page
    .getByRole("menu", { name: "superwork 的项目操作" })
    .getByRole("menuitem", { name: "删除" })
    .click();
  const removeLastProjectRequest = page.waitForRequest((request) =>
    request.url().endsWith("/v1/projects/superwork/remove"),
  );
  await page
    .getByRole("dialog", { name: "移除项目" })
    .getByRole("button", { name: "删除" })
    .click();
  await removeLastProjectRequest;

  await expect(page).toHaveURL(/\/temporary$/u);
  await expect(sidebar.getByRole("button", { name: /^切换项目 /u })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "任务输入" })).toBeEnabled();
});

test("removes the legacy workspace routes", async ({ page }) => {
  for (const path of ["/login", "/workspaces", "/w/demo", "/w/demo/t/thread-1"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "页面不存在" })).toBeVisible();
  }
});

test("explains an ACP project task load failure and recovers on retry", async ({ page }) => {
  await page.route("**/v1/capabilities", (route) =>
    route.fulfill({
      json: {
        runtime: "acp",
        provider: "codex",
        feedback: { upload: false },
        goals: { clear: false, read: false, update: false },
        skills: { list: false, use: false },
        tasks: { fork: false, list: true, read: true, start: true },
        turns: { compact: false, interrupt: true, review: false, start: true, steer: false },
      },
    }),
  );
  const taskListUrl = "**/v1/projects/codexly/tasks?*";
  await page.route(taskListUrl, (route) =>
    route.fulfill({ json: { message: "Project tasks unavailable" }, status: 503 }),
  );

  await page.goto("/p/codexly");

  const failure = page.getByRole("region", { name: "项目任务列表加载失败" });
  await expect(failure).toBeVisible();
  await expect(failure.getByText("codex login")).toHaveCount(0);

  // 恢复请求后，从错误页重试应重新读取同一项目的任务列表并退出错误状态。
  await page.unroute(taskListUrl);
  const retried = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/v1/projects/codexly/tasks" && response.ok(),
  );
  await failure.getByRole("button", { name: "重试" }).click();
  await retried;
  await expect(failure).toHaveCount(0);
});

test("keeps a healthy project usable when another project task query fails", async ({ page }) => {
  let failedProjectRequestCount = 0;
  await page.route("**/v1/projects/superwork/tasks?*", async (route) => {
    failedProjectRequestCount += 1;
    await route.fulfill({
      contentType: "application/json",
      json: { message: "Project unavailable" },
      status: 503,
    });
  });

  await page.goto("/p/codexly/t/task-1");

  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  expect(failedProjectRequestCount).toBe(0);
  await sidebar.getByRole("button", { name: "切换项目 superwork" }).click();

  await expect.poll(() => failedProjectRequestCount).toBe(2);
  await expect(page.getByRole("heading", { name: "构建 macOS 工作台" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "项目任务列表加载失败" })).toHaveCount(0);
});

test("renders skills from a reopened task history", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");

  const historicalSkill = page.locator('[data-message-skill="review-security"]');
  await expect(historicalSkill).toContainText("$review-security");
  await expect(historicalSkill).toHaveCSS("color", "rgb(0, 106, 255)");
  // 吸顶摘要也包含问题文本，原文断言限定在消息 log 内，避免与回看按钮重复匹配。
  await expect(
    page.getByRole("log").getByText("完成 macOS 原生风格的三栏工作台页面。", { exact: true }),
  ).toBeVisible();
});

test("uses the available user message width before wrapping or truncating", async ({ page }) => {
  await page.route(taskSnapshotRoute("task-1"), async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: {
        ...taskSnapshotResponse,
        snapshot: {
          ...taskSnapshotResponse.snapshot,
          turns: [
            {
              ...taskSnapshot.turns[0],
              items: [
                {
                  id: "message-short-text",
                  role: "user",
                  skills: [],
                  text: "现在系统的 gh cli 是可以用的",
                  type: "message",
                },
              ],
            },
            {
              ...taskSnapshot.turns[0],
              id: "turn-skill-only",
              items: [
                {
                  id: "message-skill-only",
                  role: "user",
                  skills: [{ name: "git-commit" }],
                  text: "",
                  type: "message",
                },
              ],
            },
          ],
        },
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");

  const shortText = page.getByText("现在系统的 gh cli 是可以用的", { exact: true });
  // 快照刷新可能替换消息节点；在同一次轮询中定位并测量已布局的文本。
  await expect
    .poll(
      () =>
        shortText.evaluate((element) => {
          const textNode = element.firstChild;
          if (!(textNode instanceof Text)) {
            throw new Error("Expected a short user message text node");
          }
          const range = document.createRange();
          range.selectNodeContents(textNode);
          return range.getClientRects().length;
        }),
      { timeout: 15_000 },
    )
    .toBe(1);

  const skillLabel = page.locator('[data-message-skill="git-commit"] > span');
  const skillOverflow = await skillLabel.evaluate(
    (element) => element.scrollWidth - element.clientWidth,
  );
  expect(skillOverflow).toBeLessThanOrEqual(0);
});

test("uses subtle hairline separation across registered routes", async ({ page }) => {
  const surfaces = [
    {
      path: "/p/codexly",
      selector: "main header",
      border: "border-bottom-width",
      offset: "0px 1px 0px 0px",
    },
  ] as const;

  for (const surface of surfaces) {
    await page.goto(surface.path);
    await page.locator("html").evaluate((root) => {
      root.setAttribute("data-theme", "light");
    });
    const header = page.locator(surface.selector);
    await expect(header).toHaveCSS(surface.border, "0px");
    await expect(header).toHaveCSS("box-shadow", /rgba\(23, 23, 23, 0\.06\)/u);
    await expect
      .poll(() => header.evaluate((element) => getComputedStyle(element).boxShadow))
      .toContain(surface.offset);
  }
});

test("aligns the center toolbar with sidebar controls and inspector tabs", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();

  const mainHeader = page.getByRole("main", { name: "任务时间线" }).locator(":scope > header");
  const leftTitle = page
    .getByRole("complementary", { name: "项目侧栏" })
    .getByRole("img", { name: "CodeAgent" });
  const centerTitle = page.getByRole("heading", { name: "构建 macOS 工作台", level: 1 });
  const rightTab = page
    .getByRole("complementary", { name: "运行环境" })
    .getByRole("tab", { name: "项目" });
  const search = page.getByRole("button", { name: "全局搜索" });
  const [mainHeaderBox, leftTitleBox, centerTitleBox, rightTabBox, searchBox] = await Promise.all([
    mainHeader.boundingBox(),
    leftTitle.boundingBox(),
    centerTitle.boundingBox(),
    rightTab.boundingBox(),
    search.boundingBox(),
  ]);

  expect(mainHeaderBox).not.toBeNull();
  expect(leftTitleBox).not.toBeNull();
  expect(centerTitleBox).not.toBeNull();
  expect(rightTabBox).not.toBeNull();
  expect(searchBox).not.toBeNull();
  if (
    mainHeaderBox === null ||
    leftTitleBox === null ||
    centerTitleBox === null ||
    rightTabBox === null ||
    searchBox === null
  ) {
    return;
  }

  // 三栏顶部主控件共用同一个垂直中心，避免文字和标签上下错位。
  const centerTitlePosition = centerTitleBox.y + centerTitleBox.height / 2;
  expect(leftTitleBox.y + leftTitleBox.height / 2).toBe(centerTitlePosition);
  expect(rightTabBox.y + rightTabBox.height / 2).toBe(centerTitlePosition);

  // 折叠态搜索按钮与品牌位于同一行，不再占用第二层搜索工具栏。
  expect(searchBox.y + searchBox.height / 2).toBe(centerTitlePosition);
});
