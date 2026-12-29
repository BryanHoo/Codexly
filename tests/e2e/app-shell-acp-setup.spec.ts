import { expect, test } from "./fixtures/app-shell.js";
import { installedAcpCodex, mockAcpWorkspace } from "./fixtures/acp-defaults.js";

for (const width of [390, 1280]) {
  test(`ACP 首次检测失败可直接重试并隔离旧完成标记 ${String(width)}px @cross-browser`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const old = JSON.stringify({ engines: ["acp-fixture"], complete: false });
    await page.addInitScript((marker) => {
      if (!localStorage.getItem("codeagent:engine-setup:v1"))
        localStorage.setItem("codeagent:engine-setup:v1", marker);
    }, old);
    await page.route("**/v1/capabilities", (route) =>
      route.fulfill({
        json: {
          runtime: "acp",
          provider: "codex",
          feedback: { upload: false },
          goals: { clear: false, read: false, update: false },
          skills: { list: false, use: false },
          tasks: { fork: false, list: true, read: true, start: true },
          turns: { compact: false, interrupt: false, review: false, start: true, steer: false },
        },
      }),
    );
    const authenticationRequests: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        path === "/v1/acp/agents/codex" ||
        (path.includes("/v1/acp/agents/codex/") && request.method() !== "GET")
      )
        authenticationRequests.push(path);
    });
    await mockAcpWorkspace(page);
    let connected = true;
    await page.route("**/v1/acp/agents/codex/settings-snapshot", (route) =>
      route.fulfill({
        json: {
          profile: {
            engine: "codex",
            protocolVersion: 1,
            authMethods: [],
            authStatus: connected
              ? { kind: "account", label: "Codex" }
              : { kind: "none", label: "Not signed in" },
          },
        },
      }),
    );
    const refreshes: (string | null)[] = [];
    let delayedCatalog: Promise<undefined> | undefined;
    let enabled = true;
    let installed = true;
    await page.route(/\/v1\/acp\/registry(?:\?.*)?$/u, async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const agent = { ...installedAcpCodex, enabled, installed };
      await delayedCatalog;
      if (params.get("cached") === "true") {
        return route.fulfill({
          json: { agents: refreshes.length > 1 ? [agent] : [] },
        });
      }
      refreshes.push(params.get("refresh"));
      return refreshes.length === 1
        ? route.fulfill({
            status: 502,
            json: { code: "PROVIDER_ERROR", message: "offline", retryable: false },
          })
        : route.fulfill({ json: { agents: [agent] } });
    });

    await page.goto("/p/codexly");
    const editor = page.getByRole("textbox", { name: "任务输入", exact: true });
    await expect(page.getByRole("heading", { name: "无法检测助手" })).toBeVisible();
    await expect(editor).toHaveCount(0);
    expect(refreshes).toEqual([null]);
    expect(
      await page.evaluate(() => localStorage.getItem("codexly:acp-engine-setup:v1")),
    ).toBeNull();
    // 重试只刷新目录，成功后用返回的启用状态直接进入工作区。
    await page.getByRole("button", { name: "重新检测", exact: true }).click();
    await expect(editor).toBeVisible();
    expect(refreshes).toEqual([null, "true"]);
    expect(await page.evaluate(() => localStorage.getItem("codeagent:engine-setup:v1"))).toBe(old);
    expect(
      await page.evaluate(
        () => JSON.parse(localStorage.getItem("codexly:acp-engine-setup:v1") ?? "null") as unknown,
      ),
    ).toEqual({ engines: ["codex"], complete: true });

    // 同时延迟快照和当前目录，在工作区挂载前检查用户实际看见的页面。
    await page.evaluate(() => {
      localStorage.setItem("codexly:product-name:v1", "研发工作台");
    });
    const catalogResponse = Promise.withResolvers<undefined>();
    delayedCatalog = catalogResponse.promise;
    const catalogRequested = page.waitForRequest(/\/v1\/acp\/registry(?:\?.*)?$/u);
    await page.reload();
    await catalogRequested;
    try {
      const startup = page.getByRole("status", { name: "正在启动…" });
      await expect(startup).toContainText("研发工作台");
      await expect(startup.locator('img[src="/brand/codexly-mark.svg"]')).toBeVisible();
      await expect(page.getByRole("main", { name: "正在查找 AI 助手" })).toHaveCount(0);
    } finally {
      catalogResponse.resolve(undefined);
      delayedCatalog = undefined;
    }
    await expect(editor).toBeVisible();
    await expect.poll(() => refreshes).toEqual([null, "true", null]);
    await expect(page.getByRole("main", { name: "正在查找 AI 助手" })).toHaveCount(0);
    expect(authenticationRequests).toEqual([]);

    // 本地快照已记录退出登录时，中栏引导重新连接。
    const center = page.getByRole("main", { name: "连接 AI 助手" });
    connected = false;
    await page.reload();
    await expect(center).toBeVisible();
    await expect(editor).toHaveCount(0);
    connected = true;
    await page.reload();
    await expect(editor).toBeVisible();

    // 宿主目录成为空可用状态后，旧完成标记不能代替本次启动的真实启用状态。
    enabled = false;
    await page.reload();
    const connect = page.getByRole("heading", { name: "连接 AI 助手" });
    await expect(connect).toBeVisible();
    await page.getByRole("button", { name: "稍后设置", exact: true }).click();
    await expect(center).toBeVisible();
    await expect(editor).toHaveCount(0);
    await expect(page.locator(".workbench-pane-header")).toHaveCount(0);
    await center.getByRole("button", { name: "打开助手设置" }).click();
    await expect(page.getByRole("region", { name: "全局设置" })).toBeVisible();
    await page.reload();
    await expect(connect).toBeVisible();
    await expect(editor).toHaveCount(0);

    installed = false;
    await page.reload();
    await page.getByRole("button", { name: "稍后设置", exact: true }).click();
    await page
      .getByRole("main", { name: "添加 AI 助手" })
      .getByRole("button", { name: "添加助手" })
      .click();
    await expect(
      page.getByRole("region", { name: "全局设置" }).getByRole("button", { name: "安装 Codex" }),
    ).toBeVisible();
    await expect(editor).toHaveCount(0);
  });
}
