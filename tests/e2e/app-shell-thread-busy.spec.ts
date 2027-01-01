import type { WebSocketRoute } from "@playwright/test";
import { expect, taskSnapshot, taskSnapshotRoute, test } from "./fixtures/app-shell.js";

for (const access of ["writable", "external", "unavailable"] as const) {
  test(`已保存的正文先于写入权结果显示（${access}） @cross-browser`, async ({ page }) => {
    const engine = access === "external" ? "codex" : "acp-fixture";
    let submissions = 0;
    await page.route("**/v1/projects/codexly/submissions", (route) => {
      submissions += 1;
      return route.abort();
    });
    let socket: WebSocketRoute | undefined;
    let disconnected = access === "writable";
    await page.routeWebSocket("**/v1/projects/codexly/events?*", (route) => {
      if (disconnected) return route.close({ code: 1011 });
      socket = route;
      route.send(
        JSON.stringify({
          type: "connection.ready",
          version: 3,
          sessionId: "e2e-session",
          latestSequence: 0,
        }),
      );
    });
    await page.route(taskSnapshotRoute("task-1"), (route) =>
      route.fulfill({
        json: {
          checkpoint: { sequence: 0, sessionId: "e2e-session" },
          snapshot: {
            ...taskSnapshot,
            engine,
            runtime: "acp",
            settings: undefined,
            writeAccess: "checking",
          },
        },
      }),
    );
    await page.goto("/p/codexly/t/task-1");
    const answer = page.locator('[data-role="assistant"]').first();
    const editor = page.getByRole("textbox", { name: "任务输入", includeHidden: true });
    await expect(answer).toBeVisible();
    const agentStatus = page.locator("[data-composer-model]").getByRole("status");
    if (disconnected) {
      await expect(agentStatus).toHaveText("正在恢复实时连接");
      const notice = page.getByRole("region", { name: "通知" }).getByText(/请检查网络或反向代理/u);
      await expect(notice).toHaveCount(0);
      await expect(notice).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/请检查网络或反向代理/u)).toHaveCount(1);
      disconnected = false;
      await expect(notice).toHaveCount(0, { timeout: 10_000 });
    }
    // 有本地配置的 Codex 可以先显示缓存模型，冷启动的 fixture 才需要显示连接状态。
    if (engine === "codex") {
      await expect(page.getByRole("button", { name: "GPT-5.6 Sol" })).toBeVisible();
    } else {
      await expect(agentStatus).toHaveText("正在连接智能体");
    }
    await expect(page.locator('[data-composer-write-access="checking"]')).toBeVisible();
    await expect(editor).toBeEditable();
    await editor.fill("恢复期间写下的草稿");
    // 检查期间由宿主裁决发送权。模拟请求失败，确认没有丢掉草稿或自动重发。
    if (access === "external") {
      const failed = page.waitForEvent("requestfailed", (request) =>
        request.url().endsWith("/v1/projects/codexly/submissions"),
      );
      await editor.press("Enter");
      await failed;
      await expect(editor).toBeEditable();
      await expect(editor).toHaveValue("恢复期间写下的草稿");
    }
    await expect.poll(() => socket !== undefined).toBe(true);
    socket?.send(
      JSON.stringify({
        type: "events.batch",
        version: 3,
        events: [
          {
            type: "acp.write_access.updated",
            version: 2,
            sequence: 1,
            sessionId: "e2e-session",
            timestamp: "2026-12-03T00:00:00.000Z",
            taskId: "task-1",
            provider: engine,
            payload: { access },
          },
        ],
      }),
    );
    await expect(page.locator(`[data-composer-write-access="${access}"]`)).toBeVisible();
    await expect(agentStatus).toHaveCount(0);
    await expect(editor).toHaveValue("恢复期间写下的草稿");
    const edit = page.getByRole("button", {
      name: "编辑为新消息",
      exact: true,
      includeHidden: true,
    });
    if (access === "external") {
      await expect(editor).toBeDisabled();
      await expect(edit).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "复制任务", exact: true, includeHidden: true }),
      ).toHaveCount(0);
    } else {
      await expect(edit.first()).toBeAttached();
      await expect(editor).toBeEditable();
      await expect(editor).toBeFocused();
    }
    await expect(answer).toBeVisible();
    expect(submissions).toBe(access === "external" ? 1 : 0);
  });
}

for (const { width, theme } of [390, 1280].flatMap((width) =>
  ["light", "dark"].map((theme) => ({ width, theme })),
)) {
  test(`其他应用占用时仍显示历史并禁用发送 ${String(width)}px ${theme} @cross-browser`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    let submissions = 0;
    await page.route("**/v1/projects/codexly/submissions", (route) => {
      submissions += 1;
      return route.abort();
    });
    await page.route(taskSnapshotRoute("task-1"), (route) =>
      route.fulfill({
        json: {
          checkpoint: { sequence: 0, sessionId: "e2e-session" },
          snapshot: {
            ...taskSnapshot,
            runtime: "acp",
            settings: undefined,
            writeAccess: "external",
          },
        },
      }),
    );
    await page.goto("/p/codexly/t/task-1");
    await page.evaluate((scheme) => {
      document.documentElement.dataset["theme"] = scheme;
      document.documentElement.style.colorScheme = scheme;
    }, theme);
    await expect(page.locator("[data-composer-write-notice]")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    expect(
      await page
        .locator("[data-composer-write-notice]")
        .evaluate((node) => getComputedStyle(node).backgroundColor),
    ).not.toBe("rgba(0, 0, 0, 0)");
    await expect(
      page.getByRole("textbox", { name: "任务输入", includeHidden: true }),
    ).toBeDisabled();
    await expect(page.locator('[data-composer-write-access="external"] fieldset')).toHaveAttribute(
      "inert",
      "",
    );
    await expect(page.locator('[data-role="assistant"]').first()).toBeVisible();
    const form = page.locator("form[data-prompt-input]");
    const frame = await form.boundingBox();
    const overlay = await page.locator("[data-composer-write-notice]").boundingBox();
    if (!frame || !overlay) throw new Error("缺少输入框或占用提示");
    for (const key of ["x", "y", "width", "height"] as const) {
      expect(Math.abs(frame[key] - overlay[key])).toBeLessThanOrEqual(2);
    }
    await page.screenshot({ path: `.local/composer-locked-${String(width)}-${theme}.png` });
    expect(submissions).toBe(0);
  });
}
