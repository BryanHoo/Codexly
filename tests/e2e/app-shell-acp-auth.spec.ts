import { expect, test } from "./fixtures/app-shell.js";
import { mockAcpWorkspace } from "./fixtures/acp-defaults.js";

for (const width of [390, 1280]) {
  test(`ACP 连接表单显式保存与原生凭据 ${String(width)}px @cross-browser`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem(
        "codeagent:engine-setup:v1",
        JSON.stringify({ engines: ["codex"], complete: true }),
      );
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
          turns: { compact: false, interrupt: true, review: false, start: true, steer: false },
        },
      }),
    );
    await mockAcpWorkspace(page);
    let source = "native",
      baseUrl = "https://global-custom.example/v1",
      apiType = "openai",
      signedIn = false;
    const auth: { body: unknown; requestKey: string | undefined }[] = [],
      writes: unknown[] = [];
    await page.route("**/v1/acp/agents/codex/settings-snapshot", (route) =>
      route.fulfill({
        json: {
          profile: {
            engine: "codex",
            protocolVersion: 2,
            providerConfiguration: true,
            ...(baseUrl
              ? {
                  connection: {
                    source,
                    baseUrl,
                    apiType,
                    hasCredentials: true,
                    providerId: "openai",
                  },
                }
              : {}),
            authStatus: signedIn
              ? { kind: "account", label: "ChatGPT Pro", account: { email: "user@example.com" } }
              : baseUrl
                ? { kind: "gateway", label: "Custom model gateway" }
                : { kind: "none", label: "未登录" },
            authMethods: [
              { id: "api-key", name: "API Key", description: null },
              { id: "chat-gpt", name: "ChatGPT", description: null },
            ],
          },
        },
      }),
    );
    await page.route("**/v1/acp/agents/codex/logout", (route) => {
      signedIn = false;
      baseUrl = "";
      return route.fulfill({ json: {} });
    });
    await page.route("**/v1/acp/agents/codex/authenticate", (route) => {
      auth.push({
        body: route.request().postDataJSON() as unknown,
        requestKey: route.request().headers()["idempotency-key"],
      });
      signedIn = true;
      baseUrl = "";
      return route.fulfill({ json: {} });
    });
    await page.route("**/v1/acp/agents/codex/providers", (route) => {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON() as { baseUrl: string; apiType: string };
        writes.push(body);
        baseUrl = body.baseUrl;
        apiType = body.apiType;
        source = "application";
      }
      return route.fulfill({
        json: {
          providers: [
            {
              providerId: "openai",
              supported: ["openai", "openai-chat-completions"],
              required: false,
              ...(baseUrl ? { current: { apiType, baseUrl } } : {}),
            },
          ],
          restartRequired: false,
        },
      });
    });
    await page.goto("/p/codexly");
    if (width < 600) await page.getByRole("button", { name: "展开项目侧栏", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "全局设置" });
    await settings.getByRole("button", { name: "ACP", exact: true }).click();
    const status = settings.getByRole("status", { name: "连接状态", exact: true });
    const heading = settings.getByRole("heading", { name: "连接配置", exact: true });
    const url = settings.getByRole("textbox", { name: "API 地址", exact: true });
    await expect(url).toHaveValue(baseUrl);
    await expect(status).toHaveText("已配置", { timeout: 2000 });
    const headingBounds = await heading.boundingBox();
    const statusBounds = await status.boundingBox();
    const groupBounds = await settings.getByRole("region", { name: "连接配置" }).boundingBox();
    if (!headingBounds || !statusBounds || !groupBounds) throw new Error("连接配置标题未显示");
    expect(statusBounds.x).toBeGreaterThanOrEqual(headingBounds.x + headingBounds.width);
    expect(statusBounds.x + statusBounds.width).toBeCloseTo(groupBounds.x + groupBounds.width, 0);
    expect(statusBounds.y + statusBounds.height / 2).toBeCloseTo(
      headingBounds.y + headingBounds.height / 2,
      0,
    );
    const themeColors = await status.evaluate((element) => {
      const root = document.documentElement;
      const previous = root.dataset["theme"];
      try {
        return ["light", "dark"].map((theme) => {
          root.dataset["theme"] = theme;
          const style = getComputedStyle(element);
          return { color: style.color, background: style.backgroundColor };
        });
      } finally {
        if (previous === undefined) delete root.dataset["theme"];
        else root.dataset["theme"] = previous;
      }
    });
    expect(themeColors[0]).not.toEqual(themeColors[1]);
    await expect(settings.getByRole("heading", { name: "ACP", exact: true })).toHaveCount(0);
    await expect(settings.getByText("Custom model gateway", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "全局设置", exact: true })).toBeVisible();
    await expect(settings.getByRole("button", { name: "取消修改", exact: true })).toHaveCount(0);
    await expect(settings.getByRole("searchbox", { name: "搜索 Agent", exact: true })).toHaveCount(
      0,
    );
    const connection = settings.getByRole("combobox", { name: "连接方式", exact: true });
    const protocol = settings.getByRole("combobox", { name: "API 协议", exact: true });
    const signOut = settings.getByRole("button", { name: "退出", exact: true });
    await expect(protocol).toBeDisabled();
    await signOut.click();
    await expect(status).toHaveText("未登录");
    await connection.click();
    await page.getByRole("option", { name: "自定义 API", exact: true }).click();
    await protocol.click();
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.mouse.click(4, 4);
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "全局设置", exact: true })).toBeVisible();
    // 切换连接方式只编辑草稿，密钥必须填写并明确提交。
    await connection.click();
    await page.getByRole("option", { name: "账号登录", exact: true }).click();
    await settings.getByRole("combobox", { name: "登录方式", exact: true }).click();
    await page.getByRole("option", { name: "API Key", exact: true }).click();
    expect(auth).toEqual([]);
    await settings.getByRole("button", { name: "保存 API Key", exact: true }).click();
    expect(auth).toEqual([]);
    await settings.getByLabel("API Key", { exact: true }).fill("e2e-private-key");
    await settings.getByRole("button", { name: "保存 API Key", exact: true }).click();
    await expect
      .poll(() => auth)
      .toEqual([
        {
          body: {
            methodId: "api-key",
            credentials: { apiKey: "e2e-private-key" },
            attemptId: expect.stringMatching(/^[\da-f-]{36}$/iu),
          },
          requestKey: expect.any(String),
        },
      ]);
    // 认证问卷和重试必须使用与原请求相同的事务身份。
    expect(auth[0]?.body).toHaveProperty("attemptId", auth[0]?.requestKey);
    await status.hover();
    await expect(page.getByRole("tooltip")).toHaveText(/ChatGPT Pro · user@example\.com/u);
    await expect(status).toHaveText("已连接");
    await signOut.click();
    await expect(status).toHaveText("未登录");
    await connection.click();
    await page.getByRole("option", { name: "自定义 API", exact: true }).click();
    await protocol.click();
    await page.getByRole("option", { name: "OpenAI Chat Completions", exact: true }).click();
    await expect(settings.getByRole("button", { name: "保存连接", exact: true })).toBeInViewport();
    await url.fill("https://replacement.example/v1");
    await expect(settings.getByRole("button", { name: "保存连接", exact: true })).toBeDisabled();
    await settings.getByLabel("API Key", { exact: true }).fill("e2e-provider-key");
    expect(writes).toEqual([]);
    await settings.getByRole("button", { name: "保存连接", exact: true }).click();
    await expect(settings.getByText("配置来源", { exact: true })).toHaveCount(0);
    await expect(settings.getByText("应用内配置", { exact: true })).toHaveCount(0);
    await expect
      .poll(() => writes)
      .toEqual([
        {
          providerId: "openai",
          apiType: "openai-chat-completions",
          baseUrl: "https://replacement.example/v1",
          headers: { Authorization: "Bearer e2e-provider-key" },
        },
      ]);
    await expect(settings.getByLabel("API Key", { exact: true })).toHaveValue("");
    await expect(url).toBeDisabled();
    expect(
      await page
        .locator("#global-settings-trigger")
        .evaluate((element) => element.getBoundingClientRect().height),
    ).toBeGreaterThan(0);
    await page
      .getByRole("dialog", { name: "全局设置", exact: true })
      .getByRole("button", { name: "关闭", exact: true })
      .click();
    await expect(page.getByRole("dialog", { name: "全局设置", exact: true })).toHaveCount(0);
  });
}
