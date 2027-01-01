import { acpSettingsSnapshotKey, warmAcpPreviews, readCachedAcpPreview } from "../../../packages/ui/src/core/acp-preview-cache.js";
import { page, userEvent } from "vitest/browser";
import { expect, it, vi } from "vitest";
import type { AcpSettingsSnapshot } from "@codexly/protocol";
import { fixture } from "./acp-auth-settings-fixture.js";

for (const platform of ["web", "desktop"] as const) {
  it(`${platform} 升级后仅有本机连接时自动补齐全局选项，并以 App Server 版本替换旧登记`, async () => {
    const refresh = vi.fn<() => Promise<AcpSettingsSnapshot | null>>();
    const f = await fixture(platform, "zh-CN", "native", refresh);
    try {
      await f.screen.getByRole("button", { name: "常规", exact: true }).click();
      f.query.removeQueries({ queryKey: acpSettingsSnapshotKey("codex") });
      const catalog = await f.client.getAcpAgentCatalog();
      f.query.setQueryData(["acp-agent-catalog"], {
        agents: catalog.agents.map((agent) => ({ ...agent, installedVersion: "2.14.1", args: ["codex-acp"] })),
      });
      const profile = await f.client.getAcpAgent("codex");
      const defaults = await f.client.getAcpDefaults();
      defaults.configOptions.push(
        { id: "model", name: "Model", type: "select", currentValue: "sol", options: [{ value: "sol", name: "Sol" }] },
        { id: "mode", name: "Mode", type: "select", currentValue: "agent", options: [{ value: "agent", name: "Agent" }] },
      );
      const complete = { profile: { ...profile, agentInfo: { name: "Codex", version: "0.180.0" } }, defaults };
      f.client.getAcpSettingsSnapshot.mockResolvedValueOnce({
        profile: { engine: "codex", protocolVersion: 1, authMethods: [], connection: profile.connection! },
      }).mockResolvedValue(complete);
      refresh.mockResolvedValue(complete);
      await f.screen.getByRole("button", { name: "ACP", exact: true }).click();
      for (const name of ["模型", "推理强度", "权限模式"])
        await expect.element(page.getByRole("combobox", { name, exact: true })).toBeVisible();
      await expect.element(page.getByText("v0.180.0")).toBeVisible();
      await f.screen.getByRole("button", { name: "常规", exact: true }).click();
      f.query.removeQueries({ queryKey: ["acp-agent-profile", "codex"] });
      await f.screen.getByRole("button", { name: "ACP", exact: true }).click();
      await expect.element(page.getByText("v0.180.0")).toBeVisible();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(f.client.setAcpDefaultConfig).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it(`${platform} 设置页复用侧栏正在读取的 Codex 连接，补读失败时可重试`, async () => {
    const refresh = vi.fn<() => Promise<AcpSettingsSnapshot | null>>().mockRejectedValueOnce(new Error("offline"));
    const f = await fixture(platform, "zh-CN", "native", refresh);
    try {
      await f.screen.getByRole("button", { name: "常规", exact: true }).click();
      const queryKey = acpSettingsSnapshotKey("codex");
      f.query.removeQueries({ queryKey });
      const local = Promise.withResolvers<AcpSettingsSnapshot>();
      const reading = f.query.prefetchQuery({ queryKey, queryFn: () => local.promise });
      await f.screen.getByRole("button", { name: "ACP", exact: true }).click();
      const profile = await f.client.getAcpAgent("codex");
      local.resolve({ profile });
      await reading;
      await expect.element(page.getByText(/重新检测失败/u)).toBeVisible();
      await expect.element(page.getByRole("textbox", { name: "API 地址" })).toHaveValue("https://global-custom.example/v1");
      refresh.mockResolvedValueOnce({ profile, defaults: await f.client.getAcpDefaults() });
      await page.getByRole("button", { name: "重新检测" }).click();
      await expect.element(page.getByRole("combobox", { name: "推理强度" })).toBeVisible();
    } finally {
      await f.close();
    }
  });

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
      const retry = f.screen.getByRole("region", {name: "连接配置"}).getByRole("button", { name: "重试", exact: true });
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
        .element(f.screen.getByRole("region", {name: "连接配置"}).getByRole("button", { name: "重试", exact: true }))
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
}
