import { taskEngine, type AgentTask } from "@codexly/protocol";
import { expect, tasks, test } from "./fixtures/app-shell.js";
import { installedAcpCodex } from "./fixtures/acp-defaults.js";

test("左栏按启用的 Agent 筛选项目任务与时间线 @cross-browser", async ({ page }) => {
  const engine = "acp-antigravity-acp";
  let enabled = true;
  let connection: "signed-out" | "unavailable" | "connected" = "signed-out";
  let inspections = 0;
  await page.route(/\/v1\/acp\/registry(?:\?.*)?$/u, (route) =>
    route.fulfill({
      json: {
        agents: [
          installedAcpCodex,
          { ...installedAcpCodex, engine, name: "History Test", enabled },
        ],
      },
    }),
  );
  await page.route(`**/v1/acp/agents/${engine}`, async (route) => {
    inspections += 1;
    if (connection === "unavailable") {
      await route.fulfill({ status: 503, json: { message: "Agent unavailable" } });
      return;
    }
    await route.fulfill({
      json: {
        engine,
        protocolVersion: 1,
        authMethods: [],
        authStatus: { kind: connection === "connected" ? "account" : "none", label: "Test" },
      },
    });
  });
  const [pinnedTask, projectTask] = tasks;
  if (!pinnedTask || !projectTask) throw new Error("Missing sidebar task fixtures");
  const availableTask = { ...projectTask, updatedAt: new Date().toISOString() };
  const acpTask: AgentTask = { ...pinnedTask, engine, updatedAt: new Date().toISOString() };
  const olderAcpTask = { ...acpTask, id: "older-acp", updatedAt: "2025-01-01T00:00:00Z" };
  const fixtures = [acpTask, availableTask, olderAcpTask];
  const readPage = (url: URL, items: readonly AgentTask[]) => {
    const engines = url.searchParams.get("engines")?.split(",");
    return items.filter((task) => engines === undefined || engines.includes(taskEngine(task)));
  };
  await page.route("**/v1/projects/*/tasks?*", (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({
      json: {
        data: readPage(
          url,
          fixtures.filter((task) => task.projectId === url.pathname.split("/")[3]),
        ),
        nextCursor: null,
      },
    });
  });
  await page.route("**/v1/projects/codexly/tasks/catalog?*", (route) =>
    route.fulfill({ json: { data: readPage(new URL(route.request().url()), [acpTask]) } }),
  );
  await page.goto("/p/codexly");
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const projectHistory = sidebar.getByTestId("project-tree-scroll");
  const pinned = sidebar.getByTestId("sidebar-task-shortcuts");
  const timeline = sidebar.getByTestId("sidebar-task-timeline");
  const taskLink = (container: typeof sidebar) =>
    container.getByRole("link", { name: new RegExp(acpTask.title) });

  await expect(projectHistory.getByRole("link", { name: availableTask.title })).toBeVisible();
  await expect(taskLink(projectHistory).first()).toBeVisible();
  await expect(taskLink(pinned)).toBeVisible();
  const timelineToggle = sidebar.getByRole("button", { name: "切换为时间线", exact: true });
  await expect(timelineToggle).toHaveCSS("opacity", "1");
  const filter = sidebar.getByRole("button", { name: /按 Agent 筛选/u });
  await filter.click();
  await page.getByRole("menuitemradio", { name: /Antigravity/iu }).click();
  await expect(taskLink(projectHistory).first()).toBeVisible();
  await expect(projectHistory.getByRole("link", { name: availableTask.title })).toHaveCount(0);
  await timelineToggle.click();
  await expect(taskLink(timeline)).toBeVisible();
  await expect(timeline.getByRole("link", { name: new RegExp(availableTask.title) })).toHaveCount(
    0,
  );
  await filter.click();
  await page.getByRole("menuitemradio", { name: "全部 Agent" }).click();
  await expect(timeline.getByRole("link", { name: new RegExp(availableTask.title) })).toBeVisible();
  await expect(taskLink(timeline)).toBeVisible();
  await expect(timeline.getByRole("button", { name: /更早/u })).toBeVisible();

  connection = "connected";
  await page.reload();
  await expect(taskLink(pinned)).toBeVisible();
  await expect(taskLink(timeline)).toBeVisible();
  await sidebar.getByRole("button", { name: "切换为项目分组", exact: true }).click();
  await expect(taskLink(projectHistory).first()).toBeVisible();

  connection = "unavailable";
  await page.reload();
  await expect(projectHistory.getByRole("link", { name: availableTask.title })).toBeVisible();
  await expect(taskLink(projectHistory).first()).toBeVisible();
  await expect(taskLink(pinned)).toBeVisible();

  // 左栏使用已加载的任务和启用设置，打开页面或切换视图无需探测身份。
  expect(inspections).toBe(0);

  enabled = false;
  connection = "connected";
  await page.reload();
  await expect(projectHistory.getByRole("link", { name: availableTask.title })).toBeVisible();
  await expect(taskLink(projectHistory)).toHaveCount(0);
  await expect(taskLink(pinned)).toHaveCount(0);
  await expect(filter).toHaveCount(0);
  await sidebar.getByRole("button", { name: "切换为时间线", exact: true }).click();
  await expect(timeline.getByRole("link", { name: new RegExp(availableTask.title) })).toBeVisible();
  await expect(taskLink(timeline)).toHaveCount(0);
  await expect(timeline.getByRole("button", { name: /更早/u })).toHaveCount(0);
});

test("按 Agent 分页时，空项目隐藏显示更多，非空项目先显示五条", async ({ page }) => {
  const engine = "acp-antigravity-acp";
  await page.route(/\/v1\/acp\/registry(?:\?.*)?$/u, (route) =>
    route.fulfill({ json: { agents: [installedAcpCodex, { ...installedAcpCodex, engine }] } }),
  );
  const now = new Date().toISOString();
  const matching: AgentTask[] = Array.from({ length: 6 }, (_, index) => ({
    id: `filtered-${String(index)}`,
    projectId: "codexly",
    engine,
    pinned: false,
    title: `匹配任务 ${String(index + 1)}`,
    updatedAt: now,
  }));
  const others: AgentTask[] = Array.from({ length: 6 }, (_, index) => ({
    id: `other-${String(index)}`,
    projectId: "superwork",
    engine: "codex",
    pinned: false,
    title: `其他任务 ${String(index + 1)}`,
    updatedAt: now,
  }));
  await page.route("**/v1/projects/*/tasks?*", (route) => {
    const url = new URL(route.request().url());
    const engines = url.searchParams.get("engines")?.split(",");
    const offset = Number(url.searchParams.get("cursor") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "5");
    const data = [...matching, ...others].filter(
      (task) =>
        task.projectId === url.pathname.split("/")[3] &&
        (engines === undefined || engines.includes(taskEngine(task))),
    );
    return route.fulfill({
      json: {
        data: data.slice(offset, offset + limit),
        nextCursor: offset + limit < data.length ? String(offset + limit) : null,
      },
    });
  });
  await page.goto("/p/codexly");
  const history = page.getByTestId("project-tree-scroll");
  await history.getByRole("button", { name: "切换项目 superwork", exact: true }).click();
  await expect(history.getByRole("button", { name: "显示更多", exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "按 Agent 筛选", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "antigravity", exact: true }).click();
  await expect(history.getByText("暂无任务", { exact: true })).toBeVisible();
  await expect(history.getByRole("link", { name: /其他任务/u })).toHaveCount(0);
  await expect(history.getByRole("link", { name: /匹配任务/u })).toHaveCount(5);
  const more = history.getByRole("button", { name: "显示更多", exact: true });
  await expect(more).toHaveCount(1);
  const next = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname === "/v1/projects/codexly/tasks" &&
      url.searchParams.get("engines") === engine &&
      url.searchParams.get("cursor") === "5"
    );
  });
  await more.click();
  await next;
  await expect(history.getByRole("link", { name: /匹配任务/u })).toHaveCount(6);
  await expect(more).toHaveCount(0);
});

test("左栏保留其他项目的任务并隐藏加载失败提示", async ({ page }) => {
  let failedRequests = 0;
  await page.route("**/v1/projects/superwork/tasks?*", async (route) => {
    await route.fulfill({ json: { message: "Project unavailable" }, status: 503 });
    failedRequests += 1;
  });
  await page.goto("/p/codexly/t/task-1");

  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const loadError = sidebar.getByText("无法加载任务", { exact: true });
  await sidebar.getByRole("button", { name: "切换项目 superwork", exact: true }).click();
  await expect.poll(() => failedRequests).toBeGreaterThanOrEqual(2);
  await expect(sidebar.getByText("正在加载任务", { exact: true })).toHaveCount(0);
  await expect(loadError).toHaveCount(0);
  await expect(
    sidebar.getByTestId("project-tree-scroll").getByRole("link", { name: /构建 macOS 工作台/u }),
  ).toBeVisible();

  const projectViewRequests = failedRequests;
  await sidebar.getByRole("button", { name: "切换为时间线", exact: true }).click();
  const timeline = sidebar.getByTestId("sidebar-task-timeline");
  await expect.poll(() => failedRequests).toBeGreaterThanOrEqual(projectViewRequests + 2);
  await expect(timeline.getByRole("button", { name: /更早/u })).toBeVisible();
  await expect(loadError).toHaveCount(0);
});

test("切换时间线并保留项目展开、跨项目任务排序及视图偏好 @cross-browser", async ({ page }) => {
  const dates = [0, 1, 3, 8];
  const now = new Date();
  const timelineTasks = tasks.slice(0, 4).map((task, index) => ({
    ...task,
    projectId: index === 2 ? "superwork" : "codexly",
    updatedAt: new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - (dates[index] ?? 0),
      0,
    ).toISOString(),
  }));
  let catalogRequests = 0;
  await page.route("**/v1/projects/*/tasks?*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("limit") !== "100") return route.fallback();
    await route.fulfill({
      json: {
        data: timelineTasks.filter((task) => task.projectId === url.pathname.split("/")[3]),
        nextCursor: null,
      },
    });
  });
  await page.route("**/v1/projects/*/tasks/catalog*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("pinned") === "true") return route.fallback();
    catalogRequests += 1;
    await route.fulfill({
      json: { data: timelineTasks.filter((task) => task.projectId === url.pathname.split("/")[3]) },
    });
  });
  await page.goto("/p/codexly");
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  const folder = sidebar.getByRole("button", { name: "切换项目 Codexly" });
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  expect(catalogRequests).toBe(0);
  await sidebar.getByRole("button", { name: "切换为时间线", exact: true }).click();
  const timeline = sidebar.getByTestId("sidebar-task-timeline");
  for (const group of ["今天", "昨天", "近 7 天", "更早"]) {
    await expect(timeline.getByRole("heading", { name: new RegExp(group) })).toBeVisible();
  }
  const earlier = timeline.getByRole("button", { name: /更早/ });
  await expect(earlier).toHaveAttribute("aria-expanded", "false");
  expect(catalogRequests).toBe(0);
  await earlier.click();
  await expect(timeline.getByRole("link")).toHaveText(
    timelineTasks
      .map((task) => `${task.projectId === "superwork" ? "superwork" : "Codexly"}${task.title}`)
      .map((text) => new RegExp(text)),
  );
  await expect(timeline.getByRole("link").nth(2)).toHaveAttribute(
    "href",
    `/p/superwork/t/${timelineTasks[2]?.id ?? ""}`,
  );
  await sidebar.getByRole("button", { name: "切换为项目分组", exact: true }).click();
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  await sidebar.getByRole("button", { name: "切换为时间线", exact: true }).click();
  const today = timeline.getByRole("button", { name: /今天/ });
  await today.click();
  await expect(today).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(sidebar.getByTestId("sidebar-task-timeline")).toBeVisible();
  await expect(today).toHaveAttribute("aria-expanded", "false");
  await expect(earlier).toHaveAttribute("aria-expanded", "true");
});

test("时间线复用置顶与归档操作并立即更新列表", async ({ page }) => {
  await page.goto("/p/codexly");
  const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
  await sidebar.getByRole("button", { name: "切换为时间线", exact: true }).click();
  const timeline = sidebar.getByTestId("sidebar-task-timeline");
  await timeline.getByRole("button", { name: /更早/ }).click();
  const title = tasks[1]?.title ?? "";
  await timeline.getByRole("link", { name: new RegExp(title) }).hover();
  await timeline.getByRole("button", { name: `打开 ${title} 的操作菜单` }).click();
  await page.getByRole("menuitem", { name: "固定", exact: true }).click();
  await expect(
    sidebar.getByTestId("sidebar-task-shortcuts").getByRole("link", { name: new RegExp(title) }),
  ).toBeVisible();
  await timeline.getByRole("link", { name: new RegExp(title) }).hover();
  await timeline.getByRole("button", { name: `打开 ${title} 的操作菜单` }).click();
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  await expect(timeline.getByRole("link", { name: new RegExp(title) })).toHaveCount(0);
});

test.describe("移动端侧栏", () => {
  test.use({ hasTouch: true });

  test("移动端筛选并切换时间线后，导航任务自动收起侧栏", async ({ page }) => {
    await page.route(/\/v1\/acp\/registry(?:\?.*)?$/u, (route) =>
      route.fulfill({
        json: {
          agents: [
            installedAcpCodex,
            { ...installedAcpCodex, engine: "acp-antigravity-acp", name: "Antigravity" },
          ],
        },
      }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/p/codexly");
    await page.getByRole("button", { name: "展开项目侧栏", exact: true }).click();
    const sidebar = page.getByRole("complementary", { name: "项目侧栏" });
    await sidebar.getByRole("button", { name: "按 Agent 筛选", exact: true }).tap();
    await expect(page.getByRole("menuitemradio", { name: "全部 Agent" })).toBeVisible();
    await page.getByRole("menuitemradio", { name: "Codex", exact: true }).tap();
    await expect(sidebar.getByRole("button", { name: "按 Agent 筛选 · Codex" })).toBeVisible();
    await sidebar.getByRole("button", { name: "切换为时间线", exact: true }).click();
    const toggle = sidebar.getByRole("button", { name: "切换为项目分组", exact: true });
    await expect(toggle).toBeVisible();
    const bounds = await toggle.boundingBox();
    expect((bounds?.x ?? 391) + (bounds?.width ?? 0)).toBeLessThanOrEqual(390);
    await sidebar
      .getByTestId("sidebar-task-timeline")
      .getByRole("button", { name: /更早/ })
      .click();
    await sidebar.getByTestId("sidebar-task-timeline").getByRole("link").first().click();
    await expect(sidebar).not.toBeVisible();
    await expect(page).toHaveURL(/\/p\/[^/]+\/t\/[^/]+$/u);
  });
});
