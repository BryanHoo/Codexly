import { warmAcpPreviews, readCachedAcpPreview } from "../../../packages/ui/src/core/acp-preview-cache.js";
import { page, userEvent } from "vitest/browser";
import { expect, it, vi } from "vitest";
import type { AcpSettingsSnapshot } from "@codexly/protocol";
import { fixture } from "./acp-auth-settings-fixture.js";

for (const platform of ["web", "desktop"] as const) {
  it(`${platform} 修改 Codex 供应商必须重新填写密钥，编辑时隐藏旧选项，取消后恢复`, async () => {
    const f = await fixture(platform);
    try {
      const reasoning = f.screen.getByRole("combobox", { name: "推理强度" });
      const url = f.screen.getByRole("textbox", { name: "API 地址" });
      const key = f.screen.getByLabelText("API Key", { exact: true });
      const save = f.screen.getByRole("button", { name: "保存连接", exact: true });
      await expect.element(reasoning).toBeVisible();
      await f.screen.getByRole("button", { name: "修改供应商" }).click();
      await expect.element(save).toBeDisabled();
      await key.fill("previous-key");
      await url.fill("https://new.example/v1");
      await expect.element(key).toHaveValue("");
      await expect.element(reasoning).not.toBeInTheDocument();
      await key.fill("   ");
      await expect.element(save).toBeDisabled();
      await userEvent.keyboard("{Enter}");
      expect(f.client.configureAcpProvider).not.toHaveBeenCalled();
      await f.screen.getByRole("button", { name: "取消修改" }).click();
      await expect.element(reasoning).toBeVisible();
      await expect.element(url).toHaveValue("https://global-custom.example/v1");
      await expect.element(key).toHaveValue("");
    } finally {
      await f.close();
    }
  });
  it(`${platform} 同地址的 Codex 密钥丢失时清除旧预览，补填密钥后显示新选项`, async () => {
    const f = await fixture(platform);
    try {
      const reasoning = f.screen.getByRole("combobox", { name: "推理强度" });
      await expect.element(reasoning).toBeVisible();
      const defaults = await f.client.getAcpDefaults();
      await warmAcpPreviews(f.query, ["codex"], async () => ({
        configOptions: defaults.configOptions, values: { reasoning_effort: "high" },
      }));
      await f.screen.getByRole("button", { name: "常规", exact: true }).click();
      f.client.getAcpSettingsSnapshot.mockResolvedValueOnce({
        profile: {
          engine: "codex", protocolVersion: 1, authMethods: [], providerConfiguration: true,
          authStatus: { kind: "account", label: "ChatGPT" },
          connection: {
            source: "native", apiType: "openai", baseUrl: "https://global-custom.example/v1",
            hasCredentials: false,
          },
        },
        defaults,
      });
      await f.screen.getByRole("button", { name: "ACP", exact: true }).click();
      await expect.element(f.screen.getByRole("status", { name: "连接状态" })).toHaveTextContent("缺少 API Key");
      await expect.element(reasoning).not.toBeInTheDocument();
      expect(readCachedAcpPreview(f.query, "codex")).toBeUndefined();
      await f.screen.getByRole("button", { name: "修改供应商" }).click();
      await f.screen.getByLabelText("API Key", { exact: true }).fill("  replacement-key  ");
      await f.screen.getByRole("button", { name: "保存连接" }).click();
      await expect.element(reasoning).toBeVisible();
      expect(f.client.configureAcpProvider.mock.calls[0]?.[1].headers).toEqual({
        Authorization: "Bearer replacement-key",
      });
    } finally {
      await f.close();
    }
  });
  it(`${platform} Codex 保存后检测只返回旧地址或失败，不能恢复旧默认选项`, async () => {
    const refresh = vi.fn<() => Promise<AcpSettingsSnapshot | null>>();
    const f = await fixture(platform, "zh-CN", "native", refresh);
    try {
      const defaults = await f.client.getAcpDefaults();
      const profile = await f.client.getAcpAgent("codex");
      refresh.mockResolvedValueOnce({ profile, defaults }).mockRejectedValueOnce(new Error("offline"));
      await warmAcpPreviews(f.query, ["codex"], async () => null);
      await f.screen.getByRole("button", { name: "修改供应商" }).click();
      await f.screen.getByRole("textbox", { name: "API 地址" }).fill("https://new.example/v1");
      await f.screen.getByLabelText("API Key", { exact: true }).fill("new-key");
      await f.screen.getByRole("button", { name: "保存连接" }).click();
      const retry = f.screen.getByRole("button", { name: "重试", exact: true });
      await expect.element(retry).toBeVisible();
      expect(readCachedAcpPreview(f.query, "codex")).toBeUndefined();
      await retry.click();
      await expect.element(f.screen.getByText(/重新检测失败/u)).toBeVisible();
      await f.screen.getByRole("button", { name: "取消修改" }).click();
      await expect.element(f.screen.getByRole("heading", { name: "会话默认配置" })).not.toBeInTheDocument();
    } finally {
      await f.close();
    }
  });
  it(`${platform} 重新打开 ACP 时显示外部修改的 Codex 地址，不自动检测或沿用旧模型`, async () => {
    const refresh = vi.fn<() => Promise<AcpSettingsSnapshot | null>>();
    const f = await fixture(platform, "zh-CN", "native", refresh);
    try {
      const url = f.screen.getByRole("textbox", { name: "API 地址" });
      await expect.element(url).toHaveValue("https://global-custom.example/v1");
      await warmAcpPreviews(f.query, ["codex"], async () => ({
        configOptions: [], values: { model: "previous" },
      }));
      await f.screen.getByRole("button", { name: "常规", exact: true }).click();
      f.client.getAcpSettingsSnapshot.mockResolvedValueOnce({
        profile: {
          engine: "codex", protocolVersion: 1, authMethods: [],
          connection: {
            source: "native", apiType: "openai", baseUrl: "https://replacement.example/v1",
            hasCredentials: true,
          },
        },
      });
      await f.screen.getByRole("button", { name: "ACP", exact: true }).click();
      await expect.element(url).toHaveValue("https://replacement.example/v1");
      await expect.element(page.getByRole("status", { name: "连接状态" })).toHaveTextContent("已配置");
      await expect.element(page.getByRole("heading", { name: "会话默认配置" })).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "重新检测" })).toBeEnabled();
      expect(refresh).not.toHaveBeenCalled();
      expect(f.client.getAcpProviders).not.toHaveBeenCalled();
      expect(readCachedAcpPreview(f.query, "codex")).toBeUndefined();
      refresh.mockRejectedValueOnce(new Error("offline"));
      await page.getByRole("button", { name: "重新检测" }).click();
      await expect.element(page.getByText(/重新检测失败/u)).toBeVisible();
      await expect.element(url).toBeDisabled();
    } finally {
      await f.close();
    }
  });
  it(`${platform} 模型列表暂不可用时单独显示连接状态，重新检测可恢复`, async () => {
    const first = Promise.withResolvers<AcpSettingsSnapshot | null>();
    const refresh = vi.fn(() => first.promise);
    const f = await fixture(platform, "zh-CN", "native", refresh);
    try {
      const profile = await f.client.getAcpAgent("codex");
      await warmAcpPreviews(f.query, ["codex"], async () => null);
      await page.getByRole("button", { name: "重新检测" }).click();
      first.resolve({ profile });
      const warning = page.getByText(/未能读取 Codex 会话默认配置/u);
      await expect.element(warning).toBeVisible();
      await expect.element(page.getByRole("status", { name: "连接状态" })).toHaveTextContent("已连接");
      const defaults = await f.client.getAcpDefaults();
      defaults.configOptions.push({
        id: "model", name: "Model", type: "select", category: "model", currentValue: "sol",
        options: [{ value: "sol", name: "Sol" }],
      });
      refresh.mockResolvedValueOnce({ profile, defaults });
      await page.getByRole("button", { name: "重新检测" }).click();
      await expect.element(warning).not.toBeInTheDocument();
      expect(readCachedAcpPreview(f.query, "codex")?.values.model).toBe("sol");
      await expect.element(page.getByRole("combobox", { name: "推理强度" })).toBeVisible();
    } finally {
      await f.close();
    }
  });
  it(`${platform} 供应商恢复失败时可直接换地址，保存后重新确认连接`, async () => {
    const first = Promise.withResolvers<AcpSettingsSnapshot | null>();
    const refresh = vi.fn(() => first.promise);
    const f = await fixture(platform, "zh-CN", "application", refresh);
    try {
      const profile = await f.client.getAcpAgent("codex");
      await page.getByRole("button", { name: "重新检测" }).click();
      first.resolve({ profile: { ...profile, providerRestoreFailed: true } });
      await expect.element(page.getByText(/供应商连接失败/u)).toBeVisible();
      const url = f.screen.getByRole("textbox", { name: "API 地址" });
      await expect.element(url).toBeEnabled();
      await url.fill("https://new.example/v1");
      await f.screen.getByLabelText("API Key", { exact: true }).fill("new-key");
      f.client.configureAcpProvider.mockRejectedValueOnce(new Error("gateway unavailable"));
      await f.screen.getByRole("button", { name: "保存连接" }).click();
      await expect
        .element(f.screen.getByRole("button", { name: "重试", exact: true }))
        .toBeEnabled();
      await expect.element(url).toHaveValue("https://new.example/v1");
      refresh.mockImplementationOnce(async () => ({
        profile: await f.client.getAcpAgent("codex"),
      }));
      await f.screen.getByRole("button", { name: "保存连接" }).click();
      await expect
        .element(page.getByRole("status", { name: "连接状态" }))
        .toHaveTextContent("已连接");
      await expect.element(url).toHaveValue("https://new.example/v1");
      await expect.element(url).toBeDisabled();
      await f.screen.getByRole("button", { name: "修改供应商" }).click();
      await expect.element(url).toBeEnabled();
      expect(f.client.logoutAcpAgent).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
  it(`${platform} 只显示持久配置，主动检测失败后保留控件，确认登出后隐藏旧选项`, async () => {
    const first = Promise.withResolvers<AcpSettingsSnapshot | null>();
    const refresh = vi.fn(() => first.promise);
    const f = await fixture(platform, "zh-CN", "native", refresh);
    try {
      const field = page.getByRole("combobox", { name: "推理强度" });
      await expect.element(field).toBeVisible();
      expect(refresh).not.toHaveBeenCalled();
      expect(f.client.getAcpProviders).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "重新检测" }).click();
      await expect.poll(() => refresh.mock.calls.length).toBe(1);
      first.reject(new Error("network"));
      await expect.element(page.getByText("重新检测失败，正在显示上次读取的配置。")).toBeVisible();
      await expect.element(field).toBeVisible();
      refresh.mockResolvedValueOnce({
        profile: {
          engine: "codex",
          protocolVersion: 1,
          authStatus: { kind: "none", label: "未登录" },
          authMethods: [],
        },
      });
      await page.getByRole("button", { name: "重新检测" }).click();
      await expect.element(field).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("status", { name: "连接状态" }))
        .toHaveTextContent("未登录");
    } finally {
      await f.close();
    }
  });
  it(`${platform}：在发起登录的设置界面提交认证问卷`, async () => {
    const f = await fixture(platform, "zh-CN", "disconnected");
    const finish = Promise.withResolvers<Record<string, never>>();
    f.client.authenticateAcpAgent.mockReturnValueOnce(finish.promise);
    f.client.acpAuthElicitation.mockImplementation(async (_engine, input) => {
      if ("requestId" in input) {
        finish.resolve({});
        return [];
      }
      return [
        {
          type: "mcp_elicitation",
          acp: true,
          mode: "form",
          status: "pending",
          requestId: "auth-form",
          projectId: "acp-settings",
          taskId: "codex",
          turnId: input.attemptId,
          itemId: "auth-form-item",
          createdAt: "2026-11-23T00:00:00Z",
          expiresAt: null,
          serverName: "Codex",
          message: "确认认证区域",
          fields: [
            {
              id: "region",
              title: "区域",
              type: "string",
              description: null,
              required: true,
              defaultValue: null,
              format: null,
              maxLength: null,
              minLength: null,
            },
          ],
        },
      ];
    });
    try {
      await f.screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "账号登录", exact: true }).click();
      await f.screen.getByRole("combobox", { name: "登录方式", exact: true }).click();
      await page.getByRole("option", { name: "ChatGPT", exact: true }).click();
      await f.screen.getByRole("button", { name: "在浏览器中登录", exact: true }).click();
      await expect.element(f.screen.getByText("确认认证区域", { exact: true })).toBeVisible();
      await f.screen.getByRole("textbox", { name: "区域" }).fill("cn");
      await f.screen.getByRole("button", { name: "提交", exact: true }).click();
      const attemptId = f.client.authenticateAcpAgent.mock.calls[0]?.[2]?.attemptId;
      expect(attemptId).toBeTruthy();
      expect(f.client.acpAuthElicitation).toHaveBeenCalledWith("codex", {
        attemptId,
        requestId: "auth-form",
        resolution: { action: "accept", content: { region: "cn" } },
      });
      await expect
        .element(f.screen.getByText("确认认证区域", { exact: true }))
        .not.toBeInTheDocument();
    } finally {
      finish.resolve({});
      await f.close();
    }
  });
  it(`${platform}：点击设置遮罩时先收起 API 协议下拉，保留连接草稿`, async () => {
    await page.viewport(1280, 900);
    const f = await fixture(platform, "zh-CN", "disconnected");
    try {
      const dialog = f.screen.getByRole("dialog", { name: "全局设置", exact: true });
      const url = dialog.getByRole("textbox", { name: "API 地址", exact: true });
      await dialog.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "自定义 API", exact: true }).click();
      await url.fill("https://draft.example/v1");
      const protocol = dialog.getByRole("combobox", { name: "API 协议", exact: true });
      await protocol.click();
      await expect.element(page.getByRole("listbox")).toBeVisible();
      const overlay = document.querySelector('[data-slot="dialog-overlay"]');
      if (!overlay) throw new Error("找不到设置遮罩");
      const backdrop = page.elementLocator(overlay);
      await backdrop.click({ force: true, position: { x: 4, y: 4 } });
      await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
      await expect.element(dialog).toBeVisible();
      await expect.element(url).toHaveValue("https://draft.example/v1");
      expect(f.onClose).not.toHaveBeenCalled();
      await protocol.click();
      await expect.element(page.getByRole("listbox")).toBeVisible();
      await url.click({ force: true });
      await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
      expect(f.onClose).not.toHaveBeenCalled();
      await protocol.click();
      await expect.element(page.getByRole("listbox")).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
      await expect.element(protocol).toHaveFocus();
      expect(f.onClose).not.toHaveBeenCalled();
      await backdrop.click({ force: true, position: { x: 4, y: 4 } });
      await expect.poll(() => f.onClose.mock.calls.length).toBe(1);
    } finally {
      await f.close();
    }
  });
}
for (const platform of ["web", "desktop"] as const) {
  it(`${platform}：保存回执后仍未连接时保留 API 草稿并提示重试`, async () => {
    const refresh = vi.fn(async () => ({
      profile: {
        engine: "codex" as const, protocolVersion: 2, providerConfiguration: true, authMethods: [],
        authStatus: { kind: "none" as const, label: "未登录" },
      },
    }));
    const f = await fixture(platform, "zh-CN", "disconnected", refresh);
    try {
      await f.screen.getByRole("combobox", { name: "连接方式" }).click();
      await page.getByRole("option", { name: "自定义 API" }).click();
      const url = f.screen.getByRole("textbox", { name: "API 地址" });
      await url.fill("https://custom.example/v1");
      await f.screen.getByLabelText("API Key", { exact: true }).fill("custom-form-key");
      await f.screen.getByRole("button", { name: "保存连接" }).click();
      await expect.element(f.screen.getByRole("button", { name: "重试", exact: true })).toBeVisible();
      await expect.element(url).toHaveValue("https://custom.example/v1");
      await expect.element(f.screen.getByText("未登录", { exact: true })).toBeVisible();
    } finally {
      await f.close();
    }
  });
  it(`${platform}：保存自定义 API 后加载会话默认配置`, async () => {
    const f = await fixture(platform, "zh-CN", "disconnected");
    try {
      await expect.element(f.screen.getByText("未登录", { exact: true })).toBeVisible();
      expect(f.client.getAcpDefaults).not.toHaveBeenCalled();
      await f.screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "自定义 API", exact: true }).click();
      await f.screen
        .getByRole("textbox", { name: "API 地址", exact: true })
        .fill("https://custom.example/v1");
      await f.screen.getByLabelText("API Key", { exact: true }).fill("custom-form-key");
      expect(f.client.getAcpDefaults).not.toHaveBeenCalled();
      await f.screen.getByRole("button", { name: "保存连接", exact: true }).click();
      await expect
        .element(f.screen.getByRole("status", { name: "连接状态", exact: true }))
        .toHaveTextContent(/^已连接$/u);
      await expect
        .element(f.screen.getByRole("button", { name: "退出", exact: true }))
        .toBeEnabled();
      await expect
        .element(f.screen.getByRole("button", { name: "保存连接", exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(f.screen.getByRole("combobox", { name: "推理强度", exact: true }))
        .toHaveTextContent("high");
    } finally {
      await f.close();
    }
  });
  it(`${platform}：已连接时显示自定义 API 配置和退出入口`, async () => {
    const f = await fixture(platform);
    try {
      const url = f.screen.getByRole("textbox", { name: "API 地址", exact: true });
      await expect
        .element(f.screen.getByRole("dialog", { name: "全局设置", exact: true }))
        .toBeVisible();
      await expect
        .element(f.screen.getByRole("searchbox", { name: "搜索 Agent", exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(f.screen.getByRole("button", { name: "取消修改", exact: true }))
        .not.toBeInTheDocument();
      await expect.element(url).toHaveValue("https://global-custom.example/v1");
      await expect
        .element(f.screen.getByRole("heading", { name: "ACP", exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(f.screen.getByText("Custom model gateway", { exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(f.screen.getByRole("combobox", { name: "连接方式", exact: true }))
        .toHaveTextContent("自定义 API");
      await expect.element(f.screen.getByLabelText("API Key", { exact: true })).toHaveValue("");
      await expect.element(url).toBeDisabled();
      await expect
        .element(f.screen.getByRole("button", { name: "退出", exact: true }))
        .toBeEnabled();
      await expect
        .element(f.screen.getByRole("button", { name: "保存连接", exact: true }))
        .not.toBeInTheDocument();
    } finally {
      await f.close();
    }
  });
  it(`${platform}：连接表单失焦与切换分类不会自动保存`, async () => {
    const f = await fixture(platform, "zh-CN", "disconnected");
    try {
      await f.screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "自定义 API", exact: true }).click();
      await f.screen
        .getByRole("textbox", { name: "API 地址", exact: true })
        .fill("https://unsaved.example/v1");
      await f.screen.getByRole("heading", { name: "连接配置", exact: true }).click();
      expect(f.client.configureAcpProvider).not.toHaveBeenCalled();
      await f.screen.getByRole("button", { name: "常规", exact: true }).click();
      await f.screen.getByRole("button", { name: "ACP", exact: true }).click();
      await expect
        .element(f.screen.getByRole("textbox", { name: "API 地址", exact: true }))
        .not.toBeInTheDocument();
      expect(f.client.configureAcpProvider).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
  it(`${platform}：API Key 选择不会立即登录，提交完整凭据后才调用认证`, async () => {
    const f = await fixture(platform, "zh-CN", "disconnected");
    try {
      await f.screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "账号登录", exact: true }).click();
      await f.screen.getByRole("combobox", { name: "登录方式", exact: true }).click();
      await page.getByRole("option", { name: "API Key", exact: true }).click();
      expect(f.client.authenticateAcpAgent).not.toHaveBeenCalled();
      await f.screen.getByRole("button", { name: "保存 API Key", exact: true }).click();
      expect(f.client.authenticateAcpAgent).not.toHaveBeenCalled();
      await f.screen.getByLabelText("API Key", { exact: true }).fill("native-form-key");
      await f.screen.getByRole("button", { name: "保存 API Key", exact: true }).click();
      await expect.poll(() => f.client.authenticateAcpAgent.mock.calls.length).toBe(1);
      expect(f.client.authenticateAcpAgent.mock.calls[0]?.[2]).toMatchObject({
        credentials: { apiKey: "native-form-key" },
      });
      await expect
        .element(f.screen.getByRole("button", { name: "退出", exact: true }))
        .toBeEnabled();
    } finally {
      await f.close();
    }
  });
  it(`${platform}：浏览器登录失败保留表单，重试成功后刷新真实账号`, async () => {
    const f = await fixture(platform, "zh-CN", "disconnected");
    try {
      await expect.element(f.screen.getByText("未登录", { exact: true })).toBeVisible();
      f.client.authenticateAcpAgent.mockRejectedValueOnce(new Error("offline"));
      await f.screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "账号登录", exact: true }).click();
      await f.screen.getByRole("combobox", { name: "登录方式", exact: true }).click();
      await page.getByRole("option", { name: "ChatGPT", exact: true }).click();
      await f.screen.getByRole("button", { name: "在浏览器中登录", exact: true }).click();
      await expect
        .element(page.getByRole("region", { name: "通知" }).getByText(/连接未保存/u))
        .toBeVisible();
      expect(f.client.getAcpDefaults).not.toHaveBeenCalled();
      await f.screen.getByRole("button", { name: "在浏览器中登录", exact: true }).click();
      const status = f.screen.getByRole("status", { name: "连接状态", exact: true });
      await status.hover();
      await expect
        .element(page.getByRole("tooltip"))
        .toHaveTextContent("ChatGPT Pro · user@example.com");
      await expect.element(status).toHaveTextContent(/^已连接$/u);
      expect(f.client.authenticateAcpAgent).toHaveBeenCalledTimes(2);
      await expect
        .element(f.screen.getByRole("combobox", { name: "推理强度", exact: true }))
        .toHaveTextContent("high");
      const signOut = f.screen.getByRole("button", { name: "退出", exact: true });
      await expect.element(signOut).toBeEnabled();
      await userEvent.keyboard("{Escape}");
      await signOut.click();
      await expect.poll(() => f.client.logoutAcpAgent.mock.calls.length).toBe(1);
      await expect.element(status).toHaveTextContent("未登录");
      expect(f.client.authenticateAcpAgent).toHaveBeenCalledTimes(2);
    } finally {
      await f.close();
    }
  });
  it(`${platform}：取消未完成的浏览器登录，迟到响应也不提交`, async () => {
    const f = await fixture(platform, "zh-CN", "disconnected");
    let complete!: (value: Record<string, never>) => void;
    try {
      f.client.authenticateAcpAgent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      await f.screen.getByRole("combobox", { name: "登录方式", exact: true }).click();
      await page.getByRole("option", { name: "ChatGPT", exact: true }).click();
      await f.screen.getByRole("button", { name: "在浏览器中登录", exact: true }).click();
      await expect.poll(() => f.client.authenticateAcpAgent.mock.calls.length).toBe(1);
      const signal = f.client.authenticateAcpAgent.mock.calls[0]?.[2]?.signal;
      await f.screen.getByRole("button", { name: "取消", exact: true }).click();
      expect(signal?.aborted).toBe(true);
      complete({});
      await f.screen.getByRole("button", { name: "常规", exact: true }).click();
      await f.screen.getByRole("button", { name: "ACP", exact: true }).click();
      await expect
        .element(f.screen.getByRole("status", { name: "连接状态", exact: true }))
        .toHaveTextContent("未登录");
      expect(f.client.logoutAcpAgent).not.toHaveBeenCalled();
      expect(f.client.configureAcpProvider).not.toHaveBeenCalled();
    } finally {
      complete?.({});
      await f.close();
    }
  });
  it(`${platform}：退出失败保留连接，完成清理后恢复登录和保存`, async () => {
    const f = await fixture(platform, "zh-CN", "application");
    const finish = Promise.withResolvers<void>();
    const logout = f.client.logoutAcpAgent.getMockImplementation()!;
    f.client.logoutAcpAgent.mockRejectedValueOnce(new Error("offline"));
    f.client.logoutAcpAgent.mockImplementationOnce(async () => {
      await finish.promise;
      return logout();
    });
    try {
      const signOut = f.screen.getByRole("button", { name: "退出", exact: true });
      const signIn = f.screen.getByRole("button", { name: "在浏览器中登录", exact: true });
      const status = f.screen.getByRole("status", { name: "连接状态", exact: true });
      await signOut.click();
      await expect
        .element(page.getByRole("region", { name: "通知" }).getByText(/退出尚未确认/u))
        .toBeVisible();
      await expect.element(status).toHaveTextContent("已配置");
      await signOut.click();
      await expect.element(signOut).toBeDisabled();
      await expect.element(signIn).not.toBeInTheDocument();
      finish.resolve();
      await expect.element(status).toHaveTextContent("未登录");
      await expect.element(signOut).not.toBeInTheDocument();
      await f.screen.getByRole("combobox", { name: "登录方式", exact: true }).click();
      await page.getByRole("option", { name: "ChatGPT", exact: true }).click();
      await expect.element(signIn).toBeEnabled();
      await f.screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "自定义 API", exact: true }).click();
      await expect
        .element(f.screen.getByRole("button", { name: "保存连接", exact: true }))
        .toBeDisabled();
    } finally {
      finish.resolve();
      await f.close();
    }
  });
  for (const language of ["zh-CN", "en"] as const) {
    it(`${platform}：${language} 配置标签按语言显示，思考强度显示和写入 ACP 原始值`, async () => {
      const f = await fixture(platform, language);
      try {
        const reasoning = f.screen.getByRole("combobox", {
          name: language === "zh-CN" ? "推理强度" : "Reasoning effort",
          exact: true,
        });
        await expect.element(reasoning).toHaveTextContent("high");
        await reasoning.click();
        await page.getByRole("option", { name: "low", exact: true }).click();
        await expect.element(reasoning).toHaveTextContent("low");
        expect(f.client.setAcpDefaultConfig).not.toHaveBeenCalled();
        await f.screen
          .getByRole("heading", {
            name: language === "zh-CN" ? "会话默认配置" : "Session defaults",
            exact: true,
          })
          .click();
        await expect.poll(() => f.client.setAcpDefaultConfig.mock.calls.length).toBe(1);
        expect(f.client.setAcpDefaultConfig.mock.calls[0]?.slice(0, 3)).toEqual([
          "codex",
          "reasoning_effort",
          "low",
        ]);
      } finally {
        await f.close();
      }
    });
  }
}
