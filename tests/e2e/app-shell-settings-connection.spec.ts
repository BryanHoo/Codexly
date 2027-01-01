import { mockAcpDefaults } from "./fixtures/acp-defaults.js";
import { useGroupedFileChanges } from "./fixtures/conversation-display.js";
import { expect, parseRequestRecord, test } from "./fixtures/app-shell.js";
import { expectComposerSelection } from "./app-shell-settings-navigation.test-support.js";

function parseCssAlpha(color: string): number {
  const alpha =
    /\/\s*([\d.]+)\s*\)$/u.exec(color)?.[1] ??
    /rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/u.exec(color)?.[1];
  return alpha === undefined ? 1 : Number(alpha);
}

test("saves a custom API and session defaults from ACP settings", async ({ page }) => {
  let baseUrl = "https://native.example/v1";
  let connectionWrite: Record<string, unknown> | undefined;
  await mockAcpDefaults(page, () => ({
    engine: "codex",
    protocolVersion: 2,
    providerConfiguration: true,
    ...(baseUrl
      ? {
          connection: {
            source: connectionWrite === undefined ? "native" : "application",
            baseUrl,
            apiType: "openai",
            hasCredentials: true,
          },
        }
      : {}),
    authMethods: [],
  }));
  await page.route("**/v1/acp/agents/codex/logout", (route) => {
    baseUrl = "";
    return route.fulfill({ json: {} });
  });
  await page.route("**/v1/acp/agents/codex/providers", (route) => {
    if (route.request().method() === "PUT") {
      connectionWrite = parseRequestRecord(route.request().postData());
      baseUrl = String(connectionWrite["baseUrl"]);
    }
    return route.fulfill({
      json: {
        providers: [
          {
            providerId: "openai",
            supported: ["openai"],
            required: false,
            ...(baseUrl ? { current: { apiType: "openai", baseUrl } } : {}),
          },
        ],
        restartRequired: false,
      },
    });
  });
  await page.goto("/");
  await expect(page).toHaveURL(/\/p\/codexly$/u);
  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  await dialog.getByRole("button", { name: "ACP", exact: true }).click();
  const address = dialog.getByRole("textbox", { name: "API 地址", exact: true });
  await expect(address).toHaveValue(baseUrl);
  await dialog.getByRole("button", { name: "退出", exact: true }).click();
  await dialog.getByRole("combobox", { name: "连接方式", exact: true }).click();
  await page.getByRole("option", { name: "自定义 API", exact: true }).click();
  const key = dialog.getByLabel("API Key", { exact: true });
  await expect(key).toHaveValue("");
  await address.fill("https://api.example.com/v1");
  await key.fill("e2e-secret");
  await dialog.getByRole("button", { name: "保存连接", exact: true }).click();
  await expect
    .poll(() => connectionWrite)
    .toEqual({
      providerId: "openai",
      apiType: "openai",
      baseUrl: "https://api.example.com/v1",
      headers: { Authorization: "Bearer e2e-secret" },
    });
  await expect(key).toHaveValue("");
  await expect(address).toHaveValue("https://api.example.com/v1");
  await dialog.getByRole("combobox", { name: "模型", exact: true }).click();
  await page.getByRole("option", { name: "custom-coder", exact: true }).click();
  await dialog.getByRole("heading", { name: "会话默认配置", exact: true }).click();
  const reasoning = dialog.getByRole("combobox", { name: "思考强度", exact: true });
  await expect(reasoning).toHaveText("medium");
  await reasoning.click();
  await page.getByRole("option", { name: "high", exact: true }).click();
  await dialog.getByRole("heading", { name: "会话默认配置", exact: true }).click();
  await expect(reasoning).toHaveText("high");
});

test("项目目录读取失败时停留在首页，重试成功后打开原工作台", async ({ page }) => {
  await page.route("**/v1/projects", (route) =>
    route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "retry" } } }),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "工作台加载失败" })).toBeVisible();
  await expect(page).toHaveURL(/\/$/u);
  await page.unroute("**/v1/projects");
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/codexly$/u);
  await expect(page.getByRole("main", { name: "任务时间线" })).toBeVisible();
});

test("redirects the root route to the default project workbench @smoke", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByTestId("app-root")).toBeAttached();
  await expect(page).toHaveURL(/\/p\/codexly$/);
  await expect(page.getByRole("main", { name: "任务时间线" })).toBeVisible();
});

test("opens the requested settings section and aligns the sidebar footer with the branch row", async ({
  page,
}) => {
  await page.goto("/p/codexly/t/task-1");

  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const settingsTrigger = sidebar.getByRole("button", { exact: true, name: "设置" });
  const branchTrigger = page.getByRole("button", { name: /切换分支，当前分支/u });
  const [settingsTextBox, branchTextBox] = await Promise.all([
    settingsTrigger.boundingBox(),
    branchTrigger.getByText("feat/review-targets", { exact: true }).boundingBox(),
  ]);
  expect(settingsTextBox).not.toBeNull();
  expect(branchTextBox).not.toBeNull();
  if (settingsTextBox === null || branchTextBox === null) {
    throw new Error("设置或分支文字缺少布局边界");
  }
  expect(
    Math.abs(
      settingsTextBox.y + settingsTextBox.height / 2 - (branchTextBox.y + branchTextBox.height / 2),
    ),
  ).toBeLessThanOrEqual(1);

  await settingsTrigger.click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  await expect(dialog.getByRole("button", { name: "常规" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.getByRole("button", { exact: true, name: "关闭" }).click();

  await sidebar.locator("#global-settings-about-trigger").click();
  await expect(dialog.getByRole("button", { name: "关于" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("defaults appearance to automatic and follows the system color scheme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/p/codexly/t/task-1");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  const automaticMode = dialog.getByRole("button", { name: "自动模式" });
  await expect(automaticMode).toHaveAttribute("aria-pressed", "true");

  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await dialog.getByRole("button", { name: "深色模式" }).click();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { exact: true, name: "关闭" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const reopenedDialog = page.getByRole("region", { name: "全局设置" });
  await reopenedDialog.getByRole("button", { name: "自动模式" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { exact: true, name: "关闭" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const languageDialog = page.getByRole("region");
  await languageDialog.getByRole("combobox", { name: "语言" }).selectOption("en");
  await page.setViewportSize({ height: 844, width: 320 });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  for (const name of ["Automatic mode", "Light mode", "Dark mode"]) {
    await expect(languageDialog.getByRole("button", { name })).toBeVisible();
    expect(
      await languageDialog.getByRole("button", { name }).evaluate((button) => {
        return button.scrollWidth <= button.clientWidth;
      }),
    ).toBe(true);
  }
  await page.getByRole("button", { exact: true, name: "Close" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("preserves the single-image workbench background when upgrading the gallery", async ({
  page,
}) => {
  await useGroupedFileChanges(page);
  await page.goto("/p/codexly/t/task-1");
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    const image = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob === null) reject(new Error("missing image"));
        else resolve(blob);
      });
    });
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open("codexly-workbench", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("background-images").put(image, "custom");
      };
      request.onerror = () => {
        reject(request.error ?? new Error("Failed to seed gallery"));
      };
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
    });
    localStorage.setItem(
      "codexly.workbench-background-preference",
      JSON.stringify({
        version: 2,
        mode: "custom",
        customImageName: "legacy.png",
        blurPercentage: 5,
        overlayOpacity: 57,
      }),
    );
  });
  await page.reload();
  const background = page.locator("[data-workbench-background]");
  await expect(background).toHaveAttribute("data-has-image", "true");
  await page.getByRole("button", { exact: true, name: "设置" }).click();
  await page.getByRole("button", { name: "选择图片", exact: true }).click();
  await expect(page.getByRole("button", { name: /legacy\.png/u }).first()).toBeVisible();
});

test("applies and restores a custom workbench background @cross-browser", async ({ page }) => {
  // 局域网 HTTP 页面仍有 getRandomValues，但不一定暴露 randomUUID。
  await page.addInitScript(() => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined });
  });
  await useGroupedFileChanges(page);
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  await dialog.getByRole("button", { name: "自定义工作台背景" }).click();
  await dialog.getByRole("button", { name: "选择图片", exact: true }).click();
  await page
    .getByRole("dialog", { name: "选择图片", exact: true })
    .locator('input[type="file"]')
    .setInputFiles("docs/images/codexly-preview.webp");
  await page
    .getByRole("dialog", { name: "选择图片", exact: true })
    .getByRole("button", { name: "完成", exact: true })
    .click();
  await dialog.getByRole("slider", { name: "壁纸遮罩不透明度" }).fill("35");
  // 设置页共用工作台背景，调整时无需退出页面即可看到图片和遮罩变化。
  const liveBackground = page.locator("[data-workbench-background]");
  await expect(liveBackground).toHaveAttribute("data-has-image", "true");
  await expect(dialog).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.locator('[data-workbench-background-overlay="true"]')).toHaveCSS(
    "opacity",
    "0.35",
  );
  const liveCanvas = page.locator('[data-workbench-background-canvas="true"]');
  const beforeBlur = await liveCanvas.evaluate((element) =>
    (element as HTMLCanvasElement).toDataURL(),
  );
  await dialog.getByRole("slider", { name: "背景模糊度" }).fill("65");
  await expect
    .poll(() => liveCanvas.evaluate((element) => (element as HTMLCanvasElement).toDataURL()))
    .not.toBe(beforeBlur);
  await page.getByRole("button", { exact: true, name: "关闭" }).click();

  const background = page.locator("[data-workbench-background]");
  await expect(background).toHaveAttribute("data-background-mode", "custom");
  await expect(background).toHaveAttribute("data-has-image", "true");
  const backgroundCanvas = page.locator('[data-workbench-background-canvas="true"]');
  await expect(backgroundCanvas).toHaveCSS("opacity", "1");
  const canvasSize = await backgroundCanvas.evaluate((element) => ({
    height: (element as HTMLCanvasElement).height,
    width: (element as HTMLCanvasElement).width,
  }));
  expect(canvasSize.height).toBeGreaterThan(0);
  expect(canvasSize.width).toBeGreaterThan(0);
  await expect(page.locator('[data-workbench-background-overlay="true"]')).toHaveCSS(
    "opacity",
    "0.35",
  );

  const transparentSurface = "rgba(0, 0, 0, 0)";
  const sidebarBackgroundAlpha = parseCssAlpha(
    await page
      .locator(".workbench-sidebar")
      .evaluate((element) => getComputedStyle(element).backgroundColor),
  );
  expect(sidebarBackgroundAlpha).toBeGreaterThan(0);
  expect(sidebarBackgroundAlpha).toBeLessThanOrEqual(0.25);
  await expect(page.getByRole("main", { name: "任务时间线" })).toHaveCSS(
    "background-color",
    transparentSurface,
  );
  await expect(page.locator(".workbench-inspector")).toHaveCSS(
    "background-color",
    transparentSurface,
  );
  const composerBackgroundAlpha = parseCssAlpha(
    await page
      .locator("[data-prompt-input]")
      .evaluate((element) => getComputedStyle(element).backgroundColor),
  );
  expect(composerBackgroundAlpha).toBeLessThanOrEqual(0.7);

  await page
    .getByRole("region", { name: /本次修改了 \d+ 个文件/u })
    .getByRole("button", { exact: true, name: "审核" })
    .click();
  const reviewPanel = page
    .locator("[data-document-workspace]")
    .getByRole("tabpanel", { name: "文件审核" });
  const reviewBackgroundAlpha = parseCssAlpha(
    await reviewPanel
      .locator("section")
      .first()
      .evaluate((element) => getComputedStyle(element).backgroundColor),
  );
  expect(reviewBackgroundAlpha).toBeGreaterThanOrEqual(0.67);
  expect(reviewBackgroundAlpha).toBeLessThanOrEqual(0.69);
  await expect(reviewPanel.getByRole("region", { name: "审核文件内容" })).toHaveCSS(
    "background-color",
    transparentSurface,
  );
  await expect(reviewPanel.locator('aside[aria-label="变更文件导航"]')).toHaveCSS(
    "background-color",
    transparentSurface,
  );
  await reviewPanel.getByRole("button", { name: "关闭文件审核" }).click();

  await page.setViewportSize({ height: 844, width: 320 });
  await page.reload();
  await expect(background).toHaveAttribute("data-background-mode", "custom");
  await expect(background).toHaveAttribute("data-has-image", "true");
  await expect(backgroundCanvas).toHaveCSS("opacity", "1");
  const restoredPreference = await page.evaluate(() =>
    localStorage.getItem("codexly.workbench-background-preference"),
  );
  expect(restoredPreference).not.toBeNull();
  expect(await page.locator("body").evaluate((body) => body.scrollWidth <= body.clientWidth)).toBe(
    true,
  );

  await page.setViewportSize({ height: 720, width: 1280 });
  const settings = page.getByRole("button", { exact: true, name: "设置" });
  const expandSidebar = page.getByRole("button", { name: "展开项目侧栏" });
  await expect(settings.or(expandSidebar).first()).toBeVisible();
  if (await expandSidebar.isVisible()) await expandSidebar.click();
  await settings.click();
  const reopenedDialog = page.getByRole("region", { name: "全局设置" });
  const settingsDialogBackgroundAlpha = parseCssAlpha(
    await reopenedDialog.evaluate((element) => getComputedStyle(element).backgroundColor),
  );
  expect(settingsDialogBackgroundAlpha).toBe(0);
  await reopenedDialog.getByRole("button", { name: "自定义工作台背景" }).click();
  await reopenedDialog.getByRole("button", { name: "选择图片", exact: true }).click();
  await page
    .getByRole("dialog", { name: "选择图片", exact: true })
    .locator('input[type="file"]')
    .setInputFiles("docs/images/codexly-preview.webp");
  await page
    .getByRole("dialog", { name: "选择图片", exact: true })
    .getByRole("button", { name: "完成", exact: true })
    .click();
  await page.getByRole("button", { exact: true, name: "关闭" }).click();
  await expect(background).toHaveAttribute("data-has-image", "true");
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("codexly.workbench-background-preference")),
    )
    .not.toBe(restoredPreference);
});

test("edits global defaults on a page without overriding task settings", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/p/codexly/t/task-1");
  const workbenchUrl = page.url();
  const taskApproval = page.getByRole("button", { name: "批准模式" });
  await expectComposerSelection(page, "GPT-5.6 Sol", "high");
  await expect(taskApproval).toHaveAttribute("value", "on-request");

  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(workbenchUrl);
  await expect(dialog.getByRole("button", { name: "常规" })).toHaveCSS(
    "justify-content",
    /^(?:flex-|flow-)?start$/u,
  );

  await dialog.getByRole("button", { name: "常规" }).click();
  await dialog.getByRole("button", { name: "深色模式" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await dialog.getByRole("button", { name: "引导", exact: true }).click();
  await dialog.getByRole("button", { name: "ACP", exact: true }).click();
  for (const [label, choice] of [
    ["审批", "从不"],
    ["工作区", "完全访问"],
    ["模型", "GPT-5.6 Terra"],
  ] as const) {
    await dialog.getByRole("combobox", { name: label, exact: true }).click();
    await page.getByRole("option", { name: choice, exact: true }).click();
    await dialog.getByRole("heading", { name: "会话默认配置", exact: true }).click();
    await expect(dialog.getByRole("combobox", { name: label, exact: true })).toBeEnabled();
  }
  await expect(dialog.getByRole("combobox", { name: "思考强度", exact: true })).toHaveText(
    "medium",
  );
  await dialog.getByRole("button", { name: "辅助生成" }).click();
  // 共享辅助生成设置使用 Radix Select，按可访问角色完成真实选择。
  await dialog.getByRole("combobox", { name: "默认模型" }).click();
  await page.getByRole("option", { name: "GPT-5.6 Terra", exact: true }).click();
  await expect(dialog.getByRole("combobox", { name: "提交思考强度" })).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Git message 提示词" }).fill("突出用户可见影响。");
  await dialog.getByRole("button", { name: "常规" }).click();
  await dialog.getByRole("combobox", { name: "默认打开方式" }).selectOption("finder");
  await page.getByRole("button", { exact: true, name: "关闭" }).click();

  await expect(dialog).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page).toHaveURL(workbenchUrl);
  await expectComposerSelection(page, "GPT-5.6 Sol", "high");
  await expect(taskApproval).toHaveAttribute("value", "on-request");

  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const reopenedDialog = page.getByRole("region", { name: "全局设置" });
  await reopenedDialog.getByRole("button", { name: "常规" }).click();
  await expect(reopenedDialog.getByRole("button", { name: "深色模式" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await reopenedDialog.getByRole("button", { name: "ACP", exact: true }).click();
  await expect(reopenedDialog.getByRole("combobox", { name: "审批", exact: true })).toHaveText(
    "从不",
  );
  await expect(reopenedDialog.getByRole("combobox", { name: "工作区", exact: true })).toHaveText(
    "完全访问",
  );
  await expect(reopenedDialog.getByRole("combobox", { name: "模型", exact: true })).toHaveText(
    "GPT-5.6 Terra",
  );
  await reopenedDialog.getByRole("button", { name: "辅助生成" }).click();
  await expect(reopenedDialog.getByRole("combobox", { name: "默认模型" })).toHaveText(
    "GPT-5.6 Terra",
  );
  await expect(reopenedDialog.getByRole("combobox", { name: "提交思考强度" })).toHaveCount(0);
  await expect(reopenedDialog.getByRole("textbox", { name: "Git message 提示词" })).toHaveValue(
    "突出用户可见影响。",
  );
  await reopenedDialog.getByRole("button", { name: "常规" }).click();
  await expect(reopenedDialog.getByRole("combobox", { name: "默认打开方式" })).toHaveValue(
    "finder",
  );

  await page.setViewportSize({ height: 844, width: 390 });
  const dialogBounds = await reopenedDialog.boundingBox();
  expect(dialogBounds).not.toBeNull();
  expect(dialogBounds?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect(dialogBounds?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect((dialogBounds?.x ?? 0) + (dialogBounds?.width ?? 0)).toBeLessThanOrEqual(390);
  expect((dialogBounds?.y ?? 0) + (dialogBounds?.height ?? 0)).toBeLessThanOrEqual(844);
  expect(
    await reopenedDialog.evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
});

test("automatically saves browser preferences", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { exact: true, name: "设置" }).click();
  await page.getByRole("combobox", { name: "语言" }).selectOption("en");
  await page.getByRole("switch", { name: "Task notifications" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByRole("button", { name: "Close" }).click();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByRole("button", { exact: true, name: "Settings" }).click();
  await expect(page.getByRole("switch", { name: "Task notifications" })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await page.getByRole("button", { name: "ACP", exact: true }).click();
  // ACP 选项名称由 agent 提供，切换应用语言不能改写原始标签。
  await expect(page.getByRole("combobox", { name: "思考强度" })).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.locator("h1").filter({ hasText: "构建 macOS 工作台" })).toBeVisible();
});

test("opens current release notes in About even if the update check fails @cross-browser", async ({
  page,
}) => {
  await page.route(/\/v1\/app-info(?:\?.*)?$/u, (route) =>
    route.fulfill({
      json: {
        appVersion: "1.3.0",
        latestVersion: null,
        releaseNotes: "### 修复\n\n- 已安装版本的更新日志。",
        status: "check-failed",
        updateAvailable: false,
      },
    }),
  );
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("region", { name: "全局设置" });
  await settings.getByRole("button", { name: "关于", exact: true }).click();
  const trigger = settings.getByRole("button", { name: "更新日志" });
  await trigger.click();

  const notes = page.getByRole("dialog", { name: "1.3.0 更新日志" });
  await expect(notes.getByText("已安装版本的更新日志。", { exact: true })).toBeVisible();
  await expect(notes.getByRole("link", { name: "更多" })).toHaveAttribute(
    "href",
    "https://github.com/BryanHoo/Codexly/blob/main/CHANGELOG.md",
  );
  await notes.getByRole("button", { name: "关闭更新日志" }).click();
  await expect(notes).toHaveCount(0);
});

test("opens update notes from the sidebar and installs an available update from About", async ({
  page,
}) => {
  let appInfoRequests = 0;
  let forcedCheckRequests = 0;
  let updateRequest: Record<string, unknown> | undefined;
  await page.route(/\/v1\/app-info(?:\?.*)?$/u, async (route) => {
    appInfoRequests += 1;
    if (new URL(route.request().url()).searchParams.get("refresh") === "true") {
      forcedCheckRequests += 1;
    }
    await route.fulfill({
      contentType: "application/json",
      json: {
        appVersion: "1.3.0",
        latestVersion: "1.4.0",
        releaseNotes: "### 新增\n\n- 添加更新日志查看入口。",
        status: "available",
        updateAvailable: true,
      },
    });
  });
  await page.route("**/v1/app-update", async (route) => {
    updateRequest = parseRequestRecord(route.request().postData());
    await route.fulfill({
      contentType: "application/json",
      json: {
        appVersion: "1.3.0",
        latestVersion: "1.4.0",
        releaseNotes: null,
        status: "restart-required",
        updateAvailable: false,
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");

  const settingsButton = page.getByRole("button", {
    name: "升级",
    exact: true,
  });
  await expect(page.locator("#global-settings-about-trigger")).toHaveText("v1.3.0");
  await expect(settingsButton.locator(".lucide-circle-arrow-up")).toBeVisible();
  await settingsButton.click();

  const sidebarNotes = page.getByRole("dialog", { name: "1.4.0 更新日志" });
  await expect(sidebarNotes.getByText("添加更新日志查看入口。", { exact: true })).toBeVisible();
  await expect(sidebarNotes.getByRole("button", { name: "更新", exact: true })).toBeEnabled();
  await sidebarNotes.getByRole("button", { name: "关闭更新日志" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  await dialog.getByRole("button", { name: "关于", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "关于" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(dialog.getByText("Codexly 版本 1.3.0", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Codex 版本", { exact: true })).toHaveCount(0);
  const githubLink = dialog.getByRole("link", { name: "GitHub", exact: true });
  await expect(githubLink).toHaveAttribute("href", "https://github.com/BryanHoo/Codexly");
  await expect(githubLink).toHaveAttribute("target", "_blank");

  // 软件更新的操作可以换行，右侧边缘应保留在设置卡片内。
  const updateGroup = dialog.getByRole("region", { name: "软件更新" });
  const updateGroupBox = await updateGroup.boundingBox();
  if (updateGroupBox === null) throw new Error("软件更新区缺少布局边界");
  const updateControlRightEdges = await Promise.all(
    [
      dialog.getByText("发现新版本 1.4.0", { exact: true }),
      dialog.getByRole("button", { name: "检查更新" }),
      dialog.getByRole("button", { name: "更新日志" }),
      dialog.getByRole("button", { name: "更新到 1.4.0" }),
    ].map(async (control) => {
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      if (box === null) throw new Error("更新操作控件缺少布局边界");
      return box.x + box.width;
    }),
  );
  expect(Math.max(...updateControlRightEdges)).toBeLessThanOrEqual(
    updateGroupBox.x + updateGroupBox.width + 1,
  );

  const initialAppInfoRequests = appInfoRequests;
  const initialForcedCheckRequests = forcedCheckRequests;
  await dialog.getByRole("button", { name: "检查更新" }).click();
  await expect.poll(() => appInfoRequests).toBeGreaterThan(initialAppInfoRequests);
  await expect.poll(() => forcedCheckRequests).toBeGreaterThan(initialForcedCheckRequests);

  await dialog.getByRole("button", { name: "更新日志" }).click();
  const releaseNotesDialog = page.getByRole("dialog", { name: "1.4.0 更新日志" });
  await expect(
    releaseNotesDialog.getByText("添加更新日志查看入口。", { exact: true }),
  ).toBeVisible();
  await releaseNotesDialog.getByRole("button", { name: "关闭更新日志" }).click();
  await expect(releaseNotesDialog).toHaveCount(0);

  await dialog.getByRole("button", { name: "更新到 1.4.0" }).click();

  await expect.poll(() => updateRequest).toEqual({ version: "1.4.0" });
  await expect(
    page.locator('[data-slot="toast-title"]').filter({ hasText: "更新完成，重启 Codexly 后生效" }),
  ).toBeVisible();
});
