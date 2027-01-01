import type { WebSocketRoute } from "@playwright/test";
import { expect, test } from "./fixtures/app-shell.js";
import { mockAcpWorkspace, installedAcpCodex } from "./fixtures/acp-defaults.js";
import { mockScheduledPlans, savedPlan } from "./fixtures/scheduled-plans.js";
test("ACP 定时任务恢复双栏，窄屏可使用已启用的 Agent 保存计划 @cross-browser", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const plans = await mockScheduledPlans(page);
  const engine = "acp-antigravity";
  await mockAcpWorkspace(page, [
    { ...installedAcpCodex, engine, name: "Antigravity", command: "/bin/antigravity" },
  ]);
  await page.route("**/v1/acp/agents/acp-antigravity/config-cache", (route) =>
    route.fulfill({ json: null }),
  );
  const oldPlanRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === "/v1/scheduled-tasks") oldPlanRequests.push(pathname);
  });
  page.on("websocket", (socket) => {
    const { pathname } = new URL(socket.url());
    if (pathname === "/v1/scheduled-tasks/events") oldPlanRequests.push(pathname);
  });
  await page.goto("/p/codexly/scheduled");
  await page.getByRole("button", { name: "新建计划", exact: true }).click();
  const list = page.locator(".acp-plan-workspace .scheduled-task-list");
  const editor = page.getByRole("region", { name: "新建计划" });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "任务输入" })).toBeVisible({
    timeout: 3000,
  });
  await expect
    .poll(async () => ((await editor.boundingBox())?.x ?? 0) - ((await list.boundingBox())?.x ?? 0))
    .toBeGreaterThan(200);

  // 使用生产构建的样式验证窄屏换行与保存能力。
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(async () => ((await editor.boundingBox())?.y ?? 0) - ((await list.boundingBox())?.y ?? 0))
    .toBeGreaterThan(0);
  await expect
    .poll(() => editor.evaluate((element) => element.scrollWidth - element.clientWidth))
    .toBeLessThanOrEqual(1);
  await editor.getByRole("textbox", { name: "计划名称" }).fill("每天巡检");
  await editor.getByRole("textbox", { name: "任务输入" }).fill("检查项目");
  await expect(editor.locator("[data-acp-model-trigger]")).toBeVisible();
  await editor.getByRole("button", { name: "保存计划" }).click();
  await expect
    .poll(() => plans.saves[0]?.definition)
    .toMatchObject({ engine, name: "每天巡检", prompt: { text: "检查项目" } });
  await page.getByRole("button", { name: "立即运行", exact: true }).click();
  await expect
    .poll(() => plans.runs[0])
    .toMatchObject({ expectedRevision: 1, expectedStateRevision: 1, runId: expect.any(String) });
  await expect(page.getByRole("button", { name: "原有计划与运行记录", exact: true })).toHaveCount(
    0,
  );
  expect(oldPlanRequests).toEqual([]);
});

test("preserves custom recurrence on rename and refreshes an automatic run", async ({ page }) => {
  const now = Date.now();
  const schedule = {
    type: "rrule" as const,
    rrule: "RRULE:FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=15;BYSECOND=0;COUNT=5",
    startAtUnixMs: Math.floor((now + 60_000) / 60_000) * 60_000,
  };
  const view = savedPlan("自定义巡检");
  view.definition.schedule = schedule;
  const plans = await mockScheduledPlans(page, view);
  let changes: WebSocketRoute | undefined;
  await page.routeWebSocket("**/v1/workbench/events", (socket) => {
    changes = socket;
    socket.send(JSON.stringify({ type: "workbench.ready" }));
  });
  let projectReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/v1/projects/codexly/tasks") projectReads += 1;
  });
  await page.clock.install({ time: new Date(now) });
  await page.route("**/v1/scheduled-tasks/preview", (route) =>
    route.fulfill({ json: { dates: [now + 86400000] } }),
  );
  await page.goto("/p/codexly/scheduled");
  await page.getByRole("button", { name: "自定义巡检", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "重复规则" })).toHaveValue("custom");
  await page.getByRole("textbox", { name: "计划名称" }).fill("重命名巡检");
  await page.clock.runFor(250);
  await page.getByRole("button", { name: "保存计划" }).click();
  await expect
    .poll(() => plans.saves[0])
    .toMatchObject({ expectedRevision: 3, expectedStateRevision: 7, definition: { schedule } });
  await expect(page.getByRole("button", { name: "重命名巡检", exact: true })).toBeVisible();
  // 离开定时任务页，仍应发现到期执行并刷新左栏列表。
  await page.getByRole("link", { name: "新建任务", exact: true }).click();
  const readsBeforeRun = plans.listReads;
  const projectReadsBeforeRun = projectReads;
  plans.history.push({
    runId: "run-auto",
    taskId: "automatic-task",
    status: "started",
    error: null,
    claimedAt: now + 60_000,
    definitionRevision: 4,
  });
  await page.clock.fastForward(61_500);
  expect(plans.listReads).toBe(readsBeforeRun);
  expect(changes).toBeDefined();
  // 离开计划页后，仅凭任务目录通知同步侧栏，不轮询计划或运行历史。
  changes?.send(
    JSON.stringify({
      type: "catalog.changed",
      reset: false,
      projects: false,
      preferences: false,
      tasks: ["codexly"],
      queues: [],
    }),
  );
  await expect.poll(() => projectReads).toBeGreaterThan(projectReadsBeforeRun);
  expect(plans.listReads).toBe(readsBeforeRun);
  await page.getByRole("link", { name: "定时任务", exact: true }).click();
  await page.getByRole("button", { name: "重命名巡检", exact: true }).click();
  let navigationReads = 0;
  let legacyArchiveReads = 0;
  await page.route("**/v1/projects/codexly/tasks/automatic-task/navigation", (route) => {
    navigationReads += 1;
    return route.fulfill({ json: { task: null } });
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/v1/projects/codexly/tasks" && url.searchParams.has("archived")) {
      legacyArchiveReads += 1;
    }
  });
  const run = page.getByRole("button", { name: "打开任务", exact: true });
  await run.click();
  await expect(page.getByText("任务已删除、归档或不可用。", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/scheduled$/u);
  // 通知可能覆盖运行记录，且悬停会暂停消失计时。用键盘重试，验证再次访问确实重新查询。
  await run.press("Enter");
  await expect.poll(() => navigationReads).toBe(2);
  expect(legacyArchiveReads).toBe(0);
  await expect(page).toHaveURL(/\/scheduled$/u);
});

test("新建、停用、手动运行和删除均携带用户查看的计划版本", async ({ page }) => {
  const plans = await mockScheduledPlans(page);
  await page.route("**/v1/scheduled-tasks/preview", (route) =>
    route.fulfill({ json: { dates: [Date.now() + 86400000] } }),
  );
  await page.goto("/p/codexly");
  await page.getByRole("link", { name: "定时任务" }).click();
  await expect(page).toHaveURL(/\/p\/codexly\/scheduled$/u);
  await page.getByRole("button", { name: "新建计划" }).click();
  await page.getByRole("textbox", { name: "计划名称" }).fill("每日巡检");
  await page.getByRole("combobox", { name: "重复规则" }).selectOption("daily");
  await page.getByRole("textbox", { name: "任务输入" }).fill("检查最新改动");
  await page.getByRole("checkbox", { name: "启用计划" }).click();
  await page.getByRole("button", { name: "保存计划" }).click();

  await expect(page.getByRole("button", { name: "每日巡检", exact: true })).toBeVisible();
  await expect
    .poll(() => plans.saves[0])
    .toMatchObject({
      expectedRevision: 0,
      expectedStateRevision: 0,
      definition: { enabled: true },
    });
  const toggle = page.getByRole("checkbox", { name: "启用计划" });
  await toggle.click();
  await page.getByRole("button", { name: "保存计划" }).click();
  await expect
    .poll(() => plans.saves[1])
    .toMatchObject({
      expectedRevision: 1,
      expectedStateRevision: 1,
      definition: { enabled: false },
    });
  await page.getByRole("button", { name: "已启用", exact: true }).click();
  await expect(page.getByRole("button", { name: "每日巡检", exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "计划名称" })).toHaveValue("每日巡检");
  await page.getByRole("button", { name: "已停用", exact: true }).click();
  await expect(page.getByRole("button", { name: "每日巡检", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "立即运行" }).click();
  await expect
    .poll(() => plans.runs[0])
    .toMatchObject({ expectedRevision: 2, expectedStateRevision: 2 });
  await page.setViewportSize({ width: 390, height: 844 });
  const viewport = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: window.innerWidth,
  }));
  expect(viewport.documentWidth).toBeLessThanOrEqual(viewport.viewportWidth);
  await expect(page.getByRole("textbox", { name: "计划名称" })).toBeVisible();
  await page.screenshot({ path: "test-results/scheduled-tasks-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: "test-results/scheduled-tasks-desktop.png", fullPage: true });
  await page.getByRole("button", { name: "任务操作 · 每日巡检", exact: true }).click();
  await page.getByRole("menuitem", { name: "删除计划", exact: true }).click();
  const deleteDialog = page.getByRole("dialog", { name: "删除此计划？", exact: true });
  await expect(deleteDialog).toBeVisible();
  await deleteDialog.getByRole("button", { name: "删除计划", exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
  expect(plans.deletes).toEqual([2]);
  await expect(page.getByRole("button", { name: "每日巡检", exact: true })).toHaveCount(0);
});
