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
      const { enabled } = route.request().postDataJSON() as { enabled: boolean };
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
            json: { agents: [installedAcpCodex, { ...antigravity, enabled }] },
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
    const probes: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        path.includes("/acp/agents/acp-antigravity-acp/") &&
        !path.endsWith("/settings-snapshot") &&
        !(path.endsWith("/config-cache") && request.method() === "GET")
      )
        probes.push(path);
    });
    await page.route("**/v1/acp/agents/acp-antigravity-acp/settings-snapshot", (route) => {
      snapshotRequests.push(route.request().method());
      return route.fulfill({
        json: snapshotRequests.includes("POST") ? { profile: antigravityProfile } : null,
      });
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
      settings.getByText("Google Antigravity 已停用。打开开关后可设置连接。"),
    ).toBeVisible();
    expect(inspections).toBe(0);
    expect(snapshotRequests).toEqual([]);

    // 真正的写入失败保留原状态，不把故障误报成未登录，也不启动 Agent。
    await enable.click();
    await expect(page.locator('[data-toast][data-type="error"]')).toHaveText(
      "未能保存启用状态，请重试。",
    );
    await expect(enable).not.toBeChecked();
    await expect(settings.getByRole("heading", { name: "连接配置", exact: true })).toHaveCount(0);
    await expect(enable).toBeEnabled();
    expect(inspections).toBe(0);
    expect(snapshotRequests).toEqual([]);
    await enable.click();
    await expect(enable).toBeChecked();
    await expect(settings.getByRole("heading", { name: "连接配置", exact: true })).toBeVisible();
    const setup = settings.getByRole("button", { name: "设置连接", exact: true });
    await expect(setup).toBeVisible();
    expect(snapshotRequests).toEqual(["GET"]);
    expect(inspections).toBe(0);
    expect(probes).toEqual([]);
    await setup.click();
    await expect(settings.getByRole("status", { name: "连接状态" })).toHaveText("已连接");
    expect(snapshotRequests).toEqual(["GET", "POST"]);
    expect(inspections).toBe(0);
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
    // 再次启用只展示已保存的配置，不能把本地数据标成新近验证的连接。
    await enable.click();
    await expect(enable).not.toBeChecked();
    await enable.click();
    await expect(settings.getByRole("status", { name: "连接状态" })).toHaveText("已配置");
    expect(snapshotRequests).toEqual(["GET", "POST", "GET"]);
    expect(inspections).toBe(0);
    expect(probes).toEqual([]);
    expect(legacy).toEqual([]);
  });
}
