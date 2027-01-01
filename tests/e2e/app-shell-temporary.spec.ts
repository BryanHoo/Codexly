import { useGroupedFileChanges } from "./fixtures/conversation-display.js";
import { selectComposerSetting } from "./fixtures/composer-settings.js";
import {
  enableLanAccess,
  expect,
  mockAppShellApi,
  parseRequestRecord,
  test,
} from "./fixtures/app-shell.js";

test("switches new chat between the temporary scope and a project", async ({ page }) => {
  await mockAppShellApi(page);
  await page.goto("/temporary");

  const selector = page.getByRole("combobox", { name: "选择新聊天项目" });
  await expect(selector).toHaveValue("temporary");
  await selector.selectOption("codexly");
  await expect(page).toHaveURL(/\/p\/codexly$/u);
  await expect(selector).toHaveValue("codexly");
  await selector.selectOption("temporary");
  await expect(page).toHaveURL(/\/temporary$/u);
  await expect(selector).toHaveValue("temporary");
});

test("downloads a generated file outside the project from a temporary task", async ({ page }) => {
  await enableLanAccess(page);
  await page.route("**/v1/temporary/files/download?*", async (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("path")).toBe("/tmp/temporary-note.md");
    expect(url.searchParams.has("rootPath")).toBe(false);
    await route.fulfill({
      body: "允许从临时任务下载",
      contentType: "application/octet-stream",
      headers: { "content-disposition": 'attachment; filename="temporary-note.md"' },
    });
  });
  await page.goto("/temporary");

  await page.getByRole("textbox", { name: "任务输入" }).fill("生成临时文件");
  await page.getByRole("button", { exact: true, name: "提交" }).click();
  await expect(page).toHaveURL(/\/temporary\/t\/temporary-task-1$/u);

  const fileReference = page.getByRole("button", { name: "temporary-note.md" });
  await fileReference.click({ button: "right" });
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "下载文件" }).click();

  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("temporary-note.md");
  const params = new URL(download.url()).searchParams;
  expect(params.get("taskId")).toBe("temporary-task-1");
  expect(params.has("rootPath")).toBe(false);
});

test("creates and restores a temporary task without exposing its internal project", async ({
  page,
}) => {
  await useGroupedFileChanges(page);
  // 显式安装，避免多文件 worker 的模块加载顺序影响该独立契约场景。
  await mockAppShellApi(page);
  const requestedPaths: string[] = [];
  let temporaryTurnOptions: Record<string, unknown> | undefined;
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    requestedPaths.push(pathname);
    if (request.method() === "POST" && pathname === "/v1/temporary/submissions") {
      const body = parseRequestRecord(request.postData());
      temporaryTurnOptions = parseRequestRecord(JSON.stringify(body["options"]));
    }
  });

  await page.goto("/temporary");

  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  await expect(sidebar.getByRole("link", { name: "新建任务" })).toBeVisible();
  const temporaryGroup = sidebar.getByRole("region", { name: "聊天" });
  await expect(temporaryGroup.getByRole("button", { name: "新建任务" })).toBeVisible();

  const input = page.getByRole("textbox", { name: "任务输入" });
  const approvalSelect = page.getByRole("button", { name: "批准模式" });
  const sandboxSelect = page.getByRole("button", { name: "沙盒模式" });
  await expect(approvalSelect).toBeEnabled();
  await expect(sandboxSelect).toHaveAttribute("value", "workspace-write");
  await selectComposerSetting(approvalSelect, "auto-review");
  await input.fill("/");
  await expect(page.getByRole("option", { name: /Security review/u })).toBeVisible();
  await expect(page.getByRole("option", { name: /代码审查/u })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /初始化/u })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /压缩/u })).toBeVisible();
  await expect(page.getByRole("option", { name: /计划/u })).toBeVisible();
  await input.fill("解释这段临时需求");
  await page.getByRole("button", { exact: true, name: "提交" }).click();

  await expect(page).toHaveURL(/\/temporary\/t\/temporary-task-1$/u);
  await expect(page.getByRole("log").getByText("解释这段临时需求", { exact: true })).toBeVisible();
  await expect(page.getByText("临时回复：解释这段临时需求", { exact: true })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "运行环境" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "展开上下文面板" })).toBeVisible();
  const changedFiles = page.getByRole("region", { name: "本次修改了 1 个文件" });
  await changedFiles.getByRole("button", { name: "审核", exact: true }).click();
  const inspector = page.getByRole("complementary", { name: "运行环境" });
  const reviewPanel = page
    .locator("[data-document-workspace]")
    .getByRole("tabpanel", { name: "文件审核" });
  await expect(reviewPanel.getByRole("heading", { name: "temporary-change.ts" })).toBeVisible();
  await reviewPanel.getByRole("button", { name: "关闭文件审核" }).click();
  await changedFiles
    .getByRole("button", { name: "已编辑 temporary-change.ts，新增 1 行，删除 1 行" })
    .click();
  const diffPanel = page
    .locator("[data-document-workspace]")
    .getByRole("region", { name: "/tmp/temporary-change.ts" });
  await expect(diffPanel.locator(".file-diff-renderer")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "temporary-change.ts" })).toHaveCount(0);
  await page
    .locator(".document-workspace-tab[data-active=true] .document-workspace-tab-close")
    .click();
  await page.getByRole("button", { name: "temporary-note.md" }).click();
  const sourcePanel = page
    .locator("[data-document-workspace]")
    .getByRole("region", { name: "/tmp/temporary-note.md" });
  await expect(sourcePanel).toContainText("允许从临时任务打开");
  await expect(
    page.locator("[data-document-workspace]").getByRole("tab", { name: "temporary-note.md" }),
  ).toHaveAttribute("aria-selected", "true");
  const inspectorLayout = await page.locator("[data-document-workspace]").evaluate((element) => {
    const tabList = element.querySelector('[role="tablist"]');
    const header = tabList?.parentElement;
    const tabPanel = header?.nextElementSibling;
    const workbenchHeader = document.querySelector("main > header");
    if (
      header === null ||
      header === undefined ||
      tabPanel === null ||
      tabPanel === undefined ||
      workbenchHeader === null
    ) {
      return null;
    }
    const headerRect = header.getBoundingClientRect();
    const panelRect = tabPanel.getBoundingClientRect();
    return {
      expectedHeaderHeight: 28,
      headerBottom: headerRect.bottom,
      headerHeight: headerRect.height,
      panelTop: panelRect.top,
    };
  });
  expect(inspectorLayout).not.toBeNull();
  expect(inspectorLayout?.headerHeight).toBe(inspectorLayout?.expectedHeaderHeight);
  expect(inspectorLayout?.panelTop).toBe(inspectorLayout?.headerBottom);
  await page.getByRole("tab", { name: "聊天", exact: true }).click();
  await page.getByRole("button", { name: "temporary-preview.png" }).click();
  const imagePanel = page
    .locator("[data-document-workspace]")
    .getByRole("region", { name: "/tmp/temporary-preview.png" });
  await expect(sourcePanel).not.toBeAttached();
  await expect(imagePanel.getByRole("img", { name: "temporary-preview.png" })).toHaveAttribute(
    "src",
    "/v1/temporary/files/image?path=%2Ftmp%2Ftemporary-preview.png&taskId=temporary-task-1",
  );
  await expect(
    page.locator("[data-document-workspace]").getByRole("tab", { name: "temporary-preview.png" }),
  ).toHaveCount(1);
  await page
    .locator(".document-workspace-tab[data-active=true] .document-workspace-tab-close")
    .click();
  await expect(imagePanel).not.toBeAttached();
  await page.getByRole("tab", { name: "聊天", exact: true }).click();
  await page.getByRole("button", { name: "temporary-report.pdf" }).click();
  const pdfPanel = page
    .locator("[data-document-workspace]")
    .getByRole("region", { name: "/tmp/temporary-report.pdf" });
  await expect(pdfPanel.getByRole("link", { name: "打开 PDF" })).toHaveAttribute(
    "href",
    "/v1/temporary/files/pdf?path=%2Ftmp%2Ftemporary-report.pdf&taskId=temporary-task-1",
  );
  expect(requestedPaths.filter((path) => path === "/v1/temporary/open")).toHaveLength(0);
  await page
    .locator(".document-workspace-tab[data-active=true] .document-workspace-tab-close")
    .click();
  await expect(pdfPanel).not.toBeAttached();
  await page.getByRole("tab", { name: "聊天", exact: true }).click();
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await expect(approvalSelect).toHaveAttribute("value", "auto-review");
  expect(temporaryTurnOptions?.["sandboxMode"]).toBe("workspace-write");
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole("tab", { name: "项目" })).toHaveCount(0);
  await expect(page.getByText("temporary-workspace")).toHaveCount(0);

  await page.reload();

  await expect(page.getByText("临时回复：解释这段临时需求", { exact: true })).toBeVisible();
  await input.fill("继续补充约束");
  await page.getByRole("button", { exact: true, name: "提交" }).click();
  await expect(page.getByText("临时回复：继续补充约束", { exact: true })).toBeVisible();

  const main = page.getByRole("main", { name: "任务时间线" });
  await main.getByRole("button", { name: "重命名任务 临时任务会话" }).click();
  const renameDialog = page.getByRole("dialog", { name: "重命名任务" });
  await renameDialog.getByRole("textbox", { name: "任务名称" }).fill("临时排查记录");
  await renameDialog.getByRole("button", { name: "保存" }).click();
  await expect(main.getByRole("heading", { name: "临时排查记录" })).toBeVisible();

  const temporaryGroupToggle = temporaryGroup.getByRole("button", { name: "聊天" });
  await temporaryGroupToggle.click();
  await expect(temporaryGroupToggle).toHaveAttribute("aria-expanded", "false");
  await expect(temporaryGroup.getByRole("link", { name: /临时排查记录/u })).toHaveCount(0);
  await page.reload();
  await expect(temporaryGroupToggle).toHaveAttribute("aria-expanded", "false");
  await expect(temporaryGroup.getByRole("link", { name: /临时排查记录/u })).toHaveCount(0);
  await temporaryGroupToggle.click();
  await expect(temporaryGroupToggle).toHaveAttribute("aria-expanded", "true");

  await temporaryGroup.getByRole("link", { name: /临时排查记录/u }).hover();
  await temporaryGroup.getByRole("button", { name: "打开 临时排查记录 的操作菜单" }).click();
  await page.getByRole("menuitem", { name: "归档" }).click();

  await expect(page).toHaveURL(/\/temporary$/u);
  await expect(temporaryGroup.getByText("临时排查记录", { exact: true })).toHaveCount(0);
  expect(requestedPaths.some((path) => path.startsWith("/v1/projects/temporary"))).toBe(false);
  expect(requestedPaths.some((path) => path.startsWith("/v1/temporary"))).toBe(true);
});

test("permanently deletes a temporary task through its public route", async ({ page }) => {
  const requestedPaths: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "DELETE") {
      requestedPaths.push(new URL(request.url()).pathname);
    }
  });
  await page.goto("/temporary");

  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("待永久删除的临时任务");
  await page.getByRole("button", { exact: true, name: "提交" }).click();
  await expect(page).toHaveURL(/\/temporary\/t\/temporary-task-1$/u);

  const temporaryGroup = page.getByRole("region", { name: "聊天" });
  const taskLink = temporaryGroup.getByRole("link", { name: /临时任务会话/u });
  await taskLink.hover();
  await temporaryGroup.getByRole("button", { name: "打开 临时任务会话 的操作菜单" }).click();
  await page.getByRole("menuitem", { name: "永久删除" }).click();
  await page
    .getByRole("dialog", { name: "永久删除任务" })
    .getByRole("button", { name: "永久删除" })
    .click();

  await expect(page).toHaveURL(/\/temporary$/u);
  await expect(temporaryGroup.getByText("临时任务会话", { exact: true })).toHaveCount(0);
  expect(requestedPaths).toEqual(["/v1/temporary/tasks/temporary-task-1"]);
});
