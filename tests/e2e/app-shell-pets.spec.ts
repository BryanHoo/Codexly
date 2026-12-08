import { expect, test, workbenchPet } from "./fixtures/app-shell.js";

test("saves pet settings without waiting for the asset download", async ({ page }) => {
  const petRequests: string[] = [];
  let releaseDownload: (() => void) | undefined;
  const downloadReleased = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  await page.route("**/v1/pets/downloads", async (route) => {
    await downloadReleased;
    await route.fulfill({
      contentType: "application/json",
      json: { pets: { data: [{ ...workbenchPet, availability: "ready" }] } },
    });
  });
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/v1/pets/downloads" || path === "/v1/settings") {
      petRequests.push(`${request.method()} ${path}`);
    }
  });

  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  await dialog.getByRole("button", { name: "宠物" }).click();
  await dialog.getByRole("switch", { name: "启用工作台宠物" }).click();
  await expect.poll(() => petRequests).toContain("POST /v1/pets/downloads");

  const save = page
    .getByRole("dialog", { name: "全局设置", exact: true })
    .getByRole("button", { name: "关闭", exact: true });
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => petRequests).toContain("PUT /v1/settings");
  await expect(dialog).toHaveCount(0);
  releaseDownload?.();
});

test("downloads, renders, moves, and restores the workbench pet", async ({ page }) => {
  const petRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/v1/pets")) petRequests.push(`${request.method()} ${path}`);
  });

  await page.goto("/p/codexly/t/task-1");
  expect(petRequests).toEqual([]);
  await expect(page.locator(".workbench-pet-layer")).toHaveCount(0);

  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const dialog = page.getByRole("region", { name: "全局设置" });
  await dialog.getByRole("button", { name: "宠物" }).click();
  await expect.poll(() => petRequests).toContain("GET /v1/pets");
  await expect.poll(() => petRequests).toContain("POST /v1/pets/downloads");
  await expect(dialog.getByText("已就绪")).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /Codex/u }).locator("canvas")).toHaveCount(1);
  // 将通知移到顶部，避免保存通知挡住宠物的拖动起点。
  await page.addStyleTag({
    content: '[data-slot="toast-viewport"] { top: 16px; bottom: auto; }',
  });
  await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/v1/settings" &&
        response.request().method() === "PUT" &&
        response.ok(),
    ),
    dialog.getByRole("switch", { name: "启用工作台宠物" }).click(),
  ]);
  await page
    .getByRole("dialog", { name: "全局设置", exact: true })
    .getByRole("button", { name: "关闭", exact: true })
    .click();

  const pet = page.getByRole("button", { name: "移动工作台宠物 Codex" });
  await expect(pet).toBeVisible();
  await expect(pet.locator("canvas")).toHaveCount(1);
  await expect
    .poll(() => petRequests.some((request) => request.startsWith("GET /v1/pets/assets/")))
    .toBe(true);

  await pet.click({ trial: true });
  const before = await pet.boundingBox();
  if (before === null) throw new Error("宠物缺少拖动边界");
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.mouse.down();
  await expect(pet).toHaveAttribute("data-dragging", "");
  await page.mouse.move(before.x - 120, before.y - 90, { steps: 8 });
  await page.mouse.up();
  const moved = await pet.boundingBox();
  if (moved === null) throw new Error("拖动后宠物缺少边界");
  expect(moved.x).toBeLessThan(before.x - 80);
  expect(moved.y).toBeLessThan(before.y - 50);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("codexly.workbench-pet-position")))
    .not.toBeNull();

  await page.reload();
  const restored = await pet.boundingBox();
  if (restored === null) throw new Error("刷新后宠物缺少边界");
  expect(Math.abs(restored.x - moved.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(restored.y - moved.y)).toBeLessThanOrEqual(2);

  await page.getByRole("button", { exact: true, name: "设置" }).click();
  await expect(page.locator(".workbench-pet-layer")).toHaveAttribute("aria-hidden", "true");
  await page
    .getByRole("dialog", { name: "全局设置", exact: true })
    .getByRole("button", { name: "关闭", exact: true })
    .click();

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await expect(pet).toBeVisible();
  await expect(pet.locator("canvas")).toHaveCount(1);
});

test("opens a temporary task from its pet bubble without entering a Project route", async ({
  page,
}) => {
  let publishActivity: (() => void) | undefined;
  let taskCompletedInBackground = false;
  await page.routeWebSocket("**/v1/workbench/events", (socket) => {
    publishActivity = () => {
      socket.send(JSON.stringify({ type: "task-activity.changed" }));
    };
  });
  await page.route("**/v1/tasks/activity", (route) =>
    route.fulfill({
      json: {
        data: taskCompletedInBackground
          ? [
              {
                projectId: "temporary",
                requiresApproval: false,
                status: "completed",
                taskId: "temporary-task-1",
                taskName: "临时任务会话",
              },
            ]
          : [],
      },
    }),
  );
  const invalidProjectRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/v1/projects/temporary/")) invalidProjectRequests.push(path);
  });
  await page.goto("/temporary");
  await page.getByRole("button", { exact: true, name: "设置" }).click();
  const settings = page.getByRole("region", { name: "全局设置" });
  await settings.getByRole("button", { name: "宠物" }).click();
  await expect(settings.getByText("已就绪")).toBeVisible();
  await settings.getByRole("switch", { name: "启用工作台宠物" }).click();
  await page
    .getByRole("dialog", { name: "全局设置", exact: true })
    .getByRole("button", { name: "关闭", exact: true })
    .click();

  await page.getByRole("textbox", { name: "任务输入" }).fill("检查临时任务");
  await page.getByRole("button", { exact: true, name: "提交" }).click();
  await expect(page).toHaveURL(/\/temporary\/t\/temporary-task-1$/u);
  await page.locator('a[href="/p/codexly/t/task-1"]').first().click();
  await expect(page).toHaveURL(/\/p\/codexly\/t\/task-1$/u);
  // 提交夹具会立即完成首个回合，此处单独发布离开临时任务后收到的后台完成提醒。
  await expect.poll(() => publishActivity).toBeDefined();
  taskCompletedInBackground = true;
  publishActivity?.();
  await page.evaluate(() => {
    const routes: string[] = [];
    Object.defineProperty(window, "__petRoutes", { value: routes });
    for (const method of ["pushState", "replaceState"] as const) {
      const original = history[method].bind(history);
      history[method] = (data, unused, url) => {
        if (url !== undefined && url !== null) routes.push(String(url));
        original(data, unused, url);
      };
    }
  });
  const bubble = page.getByRole("button", { name: /打开任务 临时任务会话/u });
  await expect(bubble).toBeVisible();
  await bubble.click();

  const routes = await page.evaluate(
    () => (window as Window & { __petRoutes?: string[] }).__petRoutes ?? [],
  );
  expect(routes).toContain("/temporary/t/temporary-task-1");
  expect(routes).not.toContain("/p/temporary/t/temporary-task-1");
  expect(invalidProjectRequests).toEqual([]);
  await expect(page).toHaveURL(/\/temporary\/t\/temporary-task-1$/u);
  await expect(page.getByRole("heading", { name: /加载失败$/u })).toHaveCount(0);
});
