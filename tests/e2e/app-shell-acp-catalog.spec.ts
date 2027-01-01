import type { AcpAgentCatalogPage, AcpAgentCatalogProgress } from "@codexly/protocol";
import { expect, test } from "./fixtures/app-shell.js";

test("首次引导可直接安装，移除最后一个助手后设置仍提供安装入口 @cross-browser", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.clock.install();
  const codefree: AcpAgentCatalogPage["agents"][number] = {
    engine: "acp-codefree-o",
    name: "CodeFree O",
    description: "",
    version: "1.0.0",
    detected: false,
    installed: false,
    enabled: false,
    environmentKeys: [],
  };
  const release = Promise.withResolvers<undefined>();
  let download: AcpAgentCatalogProgress["operations"][number]["progress"] = {
    stage: "downloading",
    received: 0,
  };
  let installing = false;
  let removalCount = 0;
  const contacts: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.includes("/acp/agents/")) return;
    if (request.method() === "GET" && /\/(config-cache|settings-snapshot)$/u.test(path)) return;
    contacts.push(path);
  });
  const profile = {
    engine: codefree.engine,
    protocolVersion: 1,
    authMethods: [],
    authStatus: { kind: "account", label: "CodeFree O" },
  };
  let configured = false;
  await page.route("**/v1/acp/agents/acp-codefree-o/settings-snapshot", (route) => {
    if (route.request().method() === "POST") configured = true;
    return route.fulfill({ json: configured ? { profile } : null });
  });
  await page.route("**/v1/acp/agents/acp-codefree-o/history/import", (route) =>
    route.fulfill({ json: {} }),
  );
  await page.route("**/v1/acp/registry/configuration", (route) => {
    expect(configured).toBe(true);
    const { enabled } = route.request().postDataJSON() as { enabled: boolean };
    return route.fulfill({
      json: {
        agents: [{ ...codefree, installed: true, enabled, command: "/bin/codefree-o" }],
      },
    });
  });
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
  await page.route(/\/v1\/acp\/registry(?:\?.*)?$/u, (route) =>
    route.fulfill({ json: { agents: [codefree] } }),
  );
  await page.route("**/v1/acp/registry/progress", (route) => {
    const operations: AcpAgentCatalogProgress["operations"] = installing
      ? [
          {
            engine: codefree.engine,
            name: codefree.name,
            action: "install",
            progress: download,
          },
        ]
      : [];
    return route.fulfill({ json: { operations } });
  });
  await page.route("**/v1/acp/registry/install", async (route) => {
    // 安装请求保持进行中，确保百分比确实通过独立进度接口更新。
    installing = true;
    await release.promise;
    installing = false;
    await route.fulfill({
      json: {
        agents: [
          {
            ...codefree,
            installed: true,
            enabled: false,
            setupPending: true,
            command: "/bin/codefree-o",
          },
        ],
      },
    });
  });
  await page.route("**/v1/acp/registry/remove", async (route) => {
    removalCount += 1;
    await route.fulfill({ json: { agents: [codefree] } });
  });
  await page.goto("/p/codexly");
  await expect(page.getByRole("heading", { name: "添加 AI 助手" })).toBeVisible();
  await page.getByRole("button", { name: "安装 CodeFree O", exact: true }).click();
  try {
    const bar = page.getByRole("progressbar", { name: "正在下载安装包" });
    await expect(bar).toHaveAttribute("aria-valuetext", /^约 \d+%$/u);
    const estimate = Number(await bar.getAttribute("aria-valuenow"));
    await page.clock.runFor(1_000);
    await expect
      .poll(async () => Number(await bar.getAttribute("aria-valuenow")))
      .toBeGreaterThan(estimate);
    download = { stage: "downloading", received: 30, total: 100 };
    await expect(bar).toHaveAttribute("aria-valuenow", "30");
    await expect(bar).not.toHaveAttribute("aria-valuetext", /^约 /u);
  } finally {
    release.resolve(undefined);
  }
  const settings = page.getByRole("region", { name: "全局设置" });
  const toggle = settings.getByRole("switch", { name: "启用 CodeFree O" });
  await expect(toggle).toBeChecked();
  await expect(settings.getByRole("status", { name: "连接状态" })).toHaveText("已连接");
  const expected = [
    "/v1/acp/agents/acp-codefree-o/settings-snapshot",
    "/v1/acp/agents/acp-codefree-o/history/import",
  ];
  await expect.poll(() => contacts).toEqual(expected);
  for (const enabled of [false, true]) {
    await toggle.click();
    await expect(toggle).toBeEnabled();
    await expect(toggle).toBeChecked({ checked: enabled });
    if (enabled)
      await expect(settings.getByRole("status", { name: "连接状态" })).toHaveText("已配置");
    await page.clock.runFor(1_500);
    await expect(page.locator('[data-toast][data-type="error"]')).toHaveCount(0);
    expect(contacts).toEqual(expected);
  }
  await settings.getByRole("button", { name: "移除 Agent" }).click();
  expect(removalCount).toBe(0);
  await page
    .getByRole("dialog", { name: "移除 CodeFree O？" })
    .getByRole("button", { name: "移除", exact: true })
    .click();
  await expect(settings.getByRole("button", { name: "CodeFree O", exact: true })).toHaveCount(0);
  await expect(settings.getByRole("heading", { name: "添加 AI 助手" })).toBeVisible();
  await expect(
    settings.getByRole("button", { name: "安装 CodeFree O", exact: true }),
  ).toBeVisible();
  expect(removalCount).toBe(1);
  expect(contacts).toEqual(expected);
});
