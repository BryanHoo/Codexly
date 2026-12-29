import { expect, test } from "./fixtures/app-shell.js";
import { installedAcpCodex, mockAcpWorkspace } from "./fixtures/acp-defaults.js";

for (const width of [390, 1280]) {
  test(`ACP 设置启用另一引擎保留旧版选择 ${String(width)}px @cross-browser`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const marker = JSON.stringify({ engines: ["codex"], complete: true });
    await page.addInitScript((old) => {
      localStorage.setItem("codeagent:engine-setup:v1", old);
    }, marker);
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
    const antigravity = {
      ...installedAcpCodex,
      engine: "acp-antigravity-acp" as const,
      name: "Google Antigravity",
      command: "/bin/agy",
      enabled: false,
    };
    await mockAcpWorkspace(page, [installedAcpCodex, antigravity]);
    const changes: { method: string; body: unknown }[] = [];
    await page.route("**/v1/acp/registry/configuration", (route) => {
      changes.push({
        method: route.request().method(),
        body: route.request().postDataJSON() as unknown,
      });
      return changes.length === 1
        ? route.fulfill({
            status: 502,
            json: { code: "PROVIDER_ERROR", message: "offline", retryable: false },
          })
        : route.fulfill({
            json: { agents: [installedAcpCodex, { ...antigravity, enabled: true }] },
          });
    });
    await page.route("**/v1/acp/agents/codex/settings-snapshot", (route) =>
      route.fulfill({
        json: { profile: { engine: "codex", protocolVersion: 2, authMethods: [] } },
      }),
    );
    const antigravityProfile = {
      engine: "acp-antigravity-acp",
      protocolVersion: 2,
      authStatus: { kind: "account", label: "Google Antigravity" },
      authMethods: [{ id: "native-login", name: "原生登录", description: null }],
    };
    let inspections = 0;
    await page.route("**/v1/acp/agents/acp-antigravity-acp", (route) => {
      inspections += 1;
      return route.fulfill({ json: antigravityProfile });
    });
    const snapshotRequests: string[] = [];
    await page.route("**/v1/acp/agents/acp-antigravity-acp/settings-snapshot", (route) => {
      snapshotRequests.push(route.request().method());
      return route.fulfill({ json: { profile: antigravityProfile } });
    });
    await page.route("**/v1/acp/agents/acp-antigravity-acp/defaults", (route) =>
      route.fulfill({
        json: { configOptions: [], defaults: {}, unmappedLegacy: [], invalidDefaults: [] },
      }),
    );
    const legacy: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/v1\/engines(?:\/|$)/u.test(path)) legacy.push(path);
    });
    await page.goto("/p/codexly");
    if (width < 600) await page.getByRole("button", { name: "展开项目侧栏", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "全局设置" });
    await settings.getByRole("button", { name: "ACP", exact: true }).click();
    await settings.getByRole("button", { name: "Google Antigravity", exact: true }).click();
    const enable = settings.getByRole("switch", { name: "启用 Google Antigravity", exact: true });
    await expect(enable).not.toBeChecked();
    await expect(enable).toBeEnabled();
    await expect(
      settings.getByText("Google Antigravity 已停用。打开开关后即可检查连接并配置。"),
    ).toBeVisible();
    expect(inspections).toBe(0);
    expect(snapshotRequests).toEqual([]);

    // 启用失败后进入连接配置，完成检查后允许重试。
    await enable.click();
    await expect(page.locator('[data-toast][data-type="error"]')).toHaveText(
      "未能更改智能体状态。请检查安装和登录状态后重试。",
    );
    await expect(enable).not.toBeChecked();
    await expect(settings.getByRole("heading", { name: "连接配置", exact: true })).toBeVisible();
    await expect(enable).toBeEnabled();
    expect(inspections).toBe(1);
    expect(snapshotRequests).toEqual([]);
    await enable.click();
    await expect(enable).toBeChecked();
    await expect(settings.getByRole("heading", { name: "连接配置", exact: true })).toBeVisible();
    await expect.poll(() => snapshotRequests).toEqual(["GET", "POST"]);
    expect(inspections).toBe(1);
    expect(changes).toHaveLength(2);
    expect(changes[0]).toEqual({
      method: "PUT",
      body: {
        engine: "acp-antigravity-acp",
        name: "Google Antigravity",
        command: "/bin/agy",
        args: [],
        enabled: true,
      },
    });
    expect(changes[1]).toEqual(changes[0]);
    expect(await page.evaluate(() => localStorage.getItem("codeagent:engine-setup:v1"))).toBe(
      marker,
    );
    expect(legacy).toEqual([]);
  });
}
