import { createAcpCapabilities } from "../../packages/protocol/src/acp-capabilities.js";
import { expect, test } from "./fixtures/app-shell.js";
import { mockAcpWorkspace } from "./fixtures/acp-defaults.js";

for (const mobile of [false, true]) {
  test(`ACP 工作台与设置不请求旧账号、引擎和历史压缩接口 ${mobile ? "mobile @cross-browser" : "desktop"}`, async ({
    page,
  }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    await mockAcpWorkspace(page);
    const legacyRequests: string[] = [];
    await page.route("**/v1/capabilities", (route) =>
      route.fulfill({ json: createAcpCapabilities("codex") }),
    );
    await page.route("**/v1/acp/agents/codex/settings-snapshot", (route) =>
      route.fulfill({
        json: {
          profile: {
            engine: "codex",
            protocolVersion: 2,
            authStatus: { kind: "api_key", label: "API Key" },
            authMethods: [],
          },
          defaults: { configOptions: [], defaults: {}, unmappedLegacy: [], invalidDefaults: [] },
        },
      }),
    );
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/v1\/(?:provider-connection|engines|history\/compress)(?:\/|$)/u.test(path)) {
        legacyRequests.push(path);
      }
    });
    await page.goto("/p/codexly/t/task-1");
    if (mobile) await page.getByRole("button", { name: "展开项目侧栏" }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "全局设置" });
    await settings.getByRole("button", { name: "ACP", exact: true }).click();
    await expect(
      settings.getByRole("heading", { name: "会话默认配置", exact: true }),
    ).toBeVisible();
    await expect(settings.getByText("智能体未提供可配置选项")).toBeVisible();
    await expect(settings.getByRole("button", { name: "压缩历史文件" })).toHaveCount(0);
    await settings.getByRole("button", { name: "辅助生成" }).click();
    await expect(settings.getByRole("textbox", { name: "Git message 提示词" })).toBeVisible();
    expect(legacyRequests).toEqual([]);
  });
}
