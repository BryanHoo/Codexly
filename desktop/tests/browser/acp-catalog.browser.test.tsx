/// <reference lib="esnext.disposable" />

import type { AgentEngine } from "@codexly/protocol";
import { useState } from "react";
import { Toaster, toast } from "@codexly/ui/core/toaster";
import { useSelectedEngines } from "@codexly/ui/core/engine-selection";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AcpSettingsPanel } from "@codexly/ui/core/acp-settings-panel";
import {
  SettingsField,
  SettingsSelect,
} from "../../src/features/settings/components/global-settings-fields.js";
import { SettingsSaveFeedbackProvider } from "@codexly/ui/core/settings-save-status";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import type { AcpAgentCatalogPage, AcpAgentCatalogProgress, AcpAgentRegistration } from "@codexly/protocol";
import "../../src/shared/styles/globals.css";
for (const width of [390, 1280])
  it(`ACP 目录在 ${width}px 支持安装指定 Agent 且不开放自定义命令`, async () => {
    await page.viewport(width, 900);
    const initial: AcpAgentCatalogPage = {
      agents: [
        {
          engine: "acp-antigravity-acp",
          name: "Google Antigravity",
          description: "Google agent",
          version: "1.0.0",
          installed: false,
          enabled: false,
          detected: false,
          environmentKeys: [],
        },
      ],
    };
    const installation = Promise.withResolvers<void>();
    const install = vi.fn(async () => {
      await installation.promise;
      return {
        agents: [
          {
            ...initial.agents[0]!,
            installed: true,
            enabled: false,
            command: "/bin/antigravity",
            args: ["--acp"],
          },
        ],
      };
    });
    const configure = vi.fn(async (input: AcpAgentRegistration) => ({
      agents: [
        { ...initial.agents[0]!, ...input, installed: true, detected: false, environmentKeys: [] },
      ],
    }));
    let signedIn = false;
    let baseUrl = "";
    const providers = {
      providers: [{ providerId: "openai", supported: ["openai"], required: false, current: null }],
      restartRequired: false,
    };
    const client = {
      authenticateAcpAgent: async () => { signedIn = true; },
      getAcpProviders: async () => providers,
      configureAcpProvider: async (_engine: AgentEngine, config: { baseUrl: string }) => {
        baseUrl = config.baseUrl;
        return providers;
      },
      getAcpAgentCatalog: vi.fn(async () => initial),
      getAcpAgentCatalogProgress: async (): Promise<AcpAgentCatalogProgress> => ({
        operations: [{
          engine: "acp-antigravity-acp", name: "Google Antigravity", action: "install",
          progress: { stage: "downloading", received: 50, total: 100 },
        }],
      }),
      installAcpAgent: install,
      configureAcpAgent: configure,
      getAcpAgent: async (engine: AgentEngine) => ({
        engine,
        protocolVersion: 2,
        providerConfiguration: true as const,
        ...(baseUrl ? { connection: { source: "application" as const, baseUrl, apiType: "openai", hasCredentials: true } } : {}),
        authStatus: { kind: signedIn ? ("account" as const) : ("none" as const), label: "Google" },
        authMethods: [{ id: "login", name: "Google" }],
      }),
      getAcpDefaults: vi.fn().mockRejectedValue(new Error("Authentication required")),
      setAcpDefaultConfig: () => Promise.reject(new Error("unused")),
    };
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsSaveFeedbackProvider>
          <AcpSettingsPanel
            client={client}
            language="zh-CN"
            Field={SettingsField}
            Select={SettingsSelect}
          />
        </SettingsSaveFeedbackProvider>
      </QueryClientProvider>,
    );
    await expect.element(screen.getByRole("heading", { name: "添加 AI 助手" })).toBeVisible();
    expect(install).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "安装 Google Antigravity", exact: true }).click();
    await expect.element(screen.getByRole("progressbar", { name: "正在下载安装包" }))
      .toHaveAttribute("aria-valuenow", "50");
    installation.resolve();
    await expect
      .element(screen.getByRole("button", { name: "Google Antigravity", exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("未登录", { exact: true })).toBeVisible();
    expect(client.getAcpDefaults).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("heading", { name: "会话默认配置", exact: true }))
      .not.toBeInTheDocument();
    expect(install).toHaveBeenCalledExactlyOnceWith(
      "acp-antigravity-acp",
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    const toggle = screen.getByRole("switch", { name: "启用 Google Antigravity" });
    await expect.element(toggle).not.toBeChecked();
    await expect.element(toggle).toBeDisabled();
    if (width === 390) {
      await screen.getByRole("button", { name: "在浏览器中登录" }).click();
    } else {
      await screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "自定义 API", exact: true }).click();
      await screen.getByRole("textbox", { name: "API 地址", exact: true }).fill("https://custom.example/v1");
      await screen.getByRole("button", { name: "保存连接", exact: true }).click();
    }
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    await toggle.click();
    await expect.element(toggle).not.toBeChecked();
    configure.mockClear();
    await screen.getByRole("button", { name: "添加 Agent", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "配置自定义 Agent" })).not.toBeInTheDocument();
    expect(configure).not.toHaveBeenCalled();
    const search = page.getByLabelText("搜索 Agent", { exact: true });
    await expect.element(search).toHaveFocus();
    const searchBounds = search.element().getBoundingClientRect();
    // 焦点描边必须完整落在每个会裁切内容的祖先范围内。
    for (let parent = search.element().parentElement; parent; parent = parent.parentElement) {
      const overflow = getComputedStyle(parent).overflowY;
      if (overflow === "visible") continue;
      const bounds = parent.getBoundingClientRect();
      expect(searchBounds.top - bounds.top).toBeGreaterThanOrEqual(3);
      expect(searchBounds.left - bounds.left).toBeGreaterThanOrEqual(3);
      if (parent.getAttribute("role") === "dialog") break;
    }
    const close = page.getByRole("button", { name: "关闭", exact: true });
    await expect.element(close).toBeVisible();
    expect(document.querySelectorAll('[data-slot="dialog-close"]')).toHaveLength(1);
    await close.click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "添加 Agent", exact: true }))
      .toHaveFocus();
    await screen.unmount();
  });
it("检测到的其他 Agent 自动进入工作区，未启动账号或模型探测", async () => {
  const { AcpEngineSetupGate } = await import("@codexly/ui/core/acp-engine-setup-gate");
  const pending = Promise.withResolvers<AcpAgentCatalogPage>();
  const getAcpAgent = vi.fn(() => Promise.reject(new Error("不应启动")));
  const client = {
    getAcpAgentCatalog: vi.fn(() => pending.promise),
    getAcpAgent,
    getAcpDefaults: () => Promise.reject(new Error("不应创建会话")),
    authenticateAcpAgent: () => Promise.resolve({}),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <AcpEngineSetupGate client={client} language="zh-CN">
        <p>工作区已就绪</p>
      </AcpEngineSetupGate>
    </QueryClientProvider>,
  );
  // 全新客户端没有本地完成标记，只有宿主目录才能确认已配置的 Agent。
  await expect.poll(() => client.getAcpAgentCatalog.mock.calls.length).toBe(1);
  await expect.element(screen.getByRole("status", { name: "正在启动…" })).toHaveTextContent("Codexly");
  await expect.element(screen.getByRole("heading", { name: "正在查找 AI 助手" })).not.toBeInTheDocument();
  pending.resolve({
    agents: [
      {
        engine: "acp-gemini",
        name: "Gemini",
        description: "",
        installed: true,
        enabled: true,
        detected: true,
        environmentKeys: [],
      },
    ],
  });
  await expect.element(screen.getByText("工作区已就绪")).toBeVisible();
  expect(getAcpAgent).not.toHaveBeenCalled();
  await screen.unmount();
});

// 每个启动用例独立验证首次初始化，不能继承其他用例的完成记录。
beforeEach(() => localStorage.removeItem("codexly:acp-engine-setup:v1"));
afterEach(() => {
  toast.dismiss();
  localStorage.removeItem("codexly:acp-engine-setup:v1");
});
function BackgroundWorkspace() {
  const [count, setCount] = useState(0);
  const engines = useSelectedEngines();
  return (
    <div>
      <button onClick={() => setCount((value) => value + 1)}>工作区操作 {count}</button>
      <output aria-label="可用 Agent">{engines?.join(",") || "暂无"}</output>
    </div>
  );
}
for (const width of [390, 1280])
  it(`${width}px 首次安装在后台继续，完成后保留工作区编辑状态`, async () => {
    await page.viewport(width, 900);
    const { AcpEngineSetupGate } = await import("@codexly/ui/core/acp-engine-setup-gate");
    const pending = Promise.withResolvers<AcpAgentCatalogPage>();
    const client = {
      getAcpAgentCatalog: vi.fn((options?: { cached?: boolean; signal?: AbortSignal }) =>
        options?.cached ? Promise.resolve({ agents: [] }) : pending.promise,
      ),
      getAcpConfigCache: () => Promise.resolve(null),
      getAcpAgentCatalogProgress: vi.fn(async (): Promise<AcpAgentCatalogProgress> => ({
        discovery: { checked: 3, total: 5 },
        operations: [{
          engine: "acp-opencode", name: "OpenCode", action: "automatic",
          progress: { stage: "installing" },
        }],
      })),
      getAcpAgent: vi.fn(() => Promise.reject(new Error("不应握手"))),
      getAcpDefaults: () => Promise.reject(new Error("不应创建会话")),
      authenticateAcpAgent: () => Promise.resolve({}),
    };
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <Toaster />
        <AcpEngineSetupGate client={client} language="zh-CN">
          <BackgroundWorkspace />
        </AcpEngineSetupGate>
      </QueryClientProvider>,
    );
    await expect.element(screen.getByRole("heading", { name: "正在查找 AI 助手" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "工作区操作 0" })).not.toBeInTheDocument();
    await expect.element(screen.getByText("3/5", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("正在下载并安装依赖")).toBeVisible();
    await screen.getByRole("button", { name: "在后台继续" }).click();
    await screen.getByRole("button", { name: "工作区操作 0" }).click();
    const discovery = client.getAcpAgentCatalog.mock.calls.find(([options]) => !options?.cached);
    expect(discovery?.[0]?.signal?.aborted).toBe(false);
    pending.resolve({
      agents: [
        {
          engine: "acp-opencode",
          name: "OpenCode",
          description: "",
          installed: true,
          enabled: true,
          detected: true,
          environmentKeys: [],
        },
      ],
    });
    await expect
      .element(screen.getByRole("status", { name: "可用 Agent" }))
      .toHaveTextContent("acp-opencode");
    await expect.element(screen.getByRole("button", { name: "工作区操作 1" })).toBeVisible();
    expect(client.getAcpAgentCatalog.mock.calls.filter(([options]) => !options?.cached)).toHaveLength(1);
    expect(client.getAcpAgent).not.toHaveBeenCalled();
    await screen.unmount();
  });
it("首次检测失败可重试，空目录可进入工作区", async () => {
  const { AcpEngineSetupGate } = await import("@codexly/ui/core/acp-engine-setup-gate");
  const getAcpAgentCatalog = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ agents: [] });
  const client = {
    getAcpAgentCatalog,
    getAcpAgent: () => Promise.reject(new Error("不应握手")),
    getAcpDefaults: () => Promise.reject(new Error("不应创建会话")),
    authenticateAcpAgent: () => Promise.resolve({}),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <Toaster />
      <AcpEngineSetupGate client={client} language="zh-CN">
        <BackgroundWorkspace />
      </AcpEngineSetupGate>
    </QueryClientProvider>,
  );
  await expect.element(screen.getByRole("heading", { name: "无法检测助手" })).toBeVisible();
  await screen.getByRole("button", { name: "重新检测", exact: true }).click();
  await expect.element(screen.getByRole("heading", { name: "添加 AI 助手" })).toBeVisible();
  await screen.getByRole("button", { name: "稍后设置" }).click();
  await expect.element(screen.getByRole("button", { name: "工作区操作 0" })).toBeVisible();
  expect(getAcpAgentCatalog).toHaveBeenCalledTimes(2);
  expect(getAcpAgentCatalog.mock.calls[1]?.[0]).toMatchObject({ refresh: true });
  await expect
    .element(screen.getByRole("status", { name: "可用 Agent" }))
    .toHaveTextContent("暂无");
  await screen.unmount();
});

it("已安装 Agent 显示更新进度，确认后才从目录移除", async () => {
  await page.viewport(390, 900);
  const data: AcpAgentCatalogPage = {
    agents: [{
      engine: "codex", name: "Codex", description: "", installed: true, enabled: true,
      detected: true, command: "/bin/codex", environmentKeys: [], canUpdate: true,
      installedVersion: "1.2.3",
    }],
  };
  const pendingUpdate = Promise.withResolvers<AcpAgentCatalogPage>();
  const checked = Promise.withResolvers<AcpAgentCatalogPage>();
  const updated: AcpAgentCatalogPage = {
    agents: data.agents.map((agent) => ({ ...agent, installedVersion: "1.2.4" })),
  };
  let updateProgress: AcpAgentCatalogProgress["operations"][number]["progress"] = {
    stage: "checking",
  };
  const updateAcpAgent = vi
    .fn(async () => updated)
    .mockImplementationOnce(() => pendingUpdate.promise);
  const removeAcpAgent = vi.fn(async () => ({ agents: [] }));
  const client = {
    getAcpAgentCatalog: (options?: { checkUpdates?: boolean }) =>
      options?.checkUpdates ? checked.promise : Promise.resolve(data),
    getAcpAgentCatalogProgress: vi.fn(async (): Promise<AcpAgentCatalogProgress> => ({
      operations: [{
        engine: "codex", name: "Codex", action: "update", progress: updateProgress,
      }],
    })),
    installAcpAgent: async () => data,
    configureAcpAgent: async () => data,
    updateAcpAgent,
    removeAcpAgent,
    getAcpAgent: async () => ({ engine: "codex" as const, protocolVersion: 2, authMethods: [] }),
    getAcpDefaults: async () => ({ configOptions: [], defaults: {}, unmappedLegacy: [], invalidDefaults: [] }),
    setAcpDefaultConfig: () => Promise.reject(new Error("unused")),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <SettingsSaveFeedbackProvider>
        <TooltipProvider>
          <AcpSettingsPanel
            client={client}
            language="zh-CN"
            Field={SettingsField}
            Select={SettingsSelect}
          />
          <Toaster />
        </TooltipProvider>
      </SettingsSaveFeedbackProvider>
    </QueryClientProvider>,
  );
  const version = screen.getByText("v1.2.3", { exact: true });
  const update = screen.getByRole("button", { name: "更新 Agent" });
  const remove = screen.getByRole("button", { name: "移除 Agent" });
  await expect.element(version).toBeVisible();
  const versionRect = version.element().getBoundingClientRect();
  for (const control of [update, remove]) {
    expect(control.element().textContent).toBe("");
    const rect = control.element().getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(versionRect.right);
    expect(rect.top + rect.height / 2).toBeCloseTo(versionRect.top + versionRect.height / 2, 0);
  }
  // 控件的左右顺序始终单独验证，避免条件分支跳过布局断言。
  expect(remove.element().getBoundingClientRect().left).toBeGreaterThan(
    update.element().getBoundingClientRect().left,
  );
  await update.hover();
  await expect.element(page.getByRole("tooltip", { name: "更新 Agent" })).toBeVisible();
  const reminder = () => page.getByRole("button", { name: "更新 Agent" }).getByTestId("acp-update-available");
  await expect.element(reminder()).not.toBeInTheDocument();
  checked.resolve({ agents: data.agents.map((agent) => ({ ...agent, updateVersion: "1.2.4" })) });
  await expect.element(reminder()).toBeVisible();
  expect(update.element().contains(version.element())).toBe(true);
  expect(reminder().element().getBoundingClientRect().left).toBeGreaterThanOrEqual(
    version.element().getBoundingClientRect().right,
  );
  await expect
    .element(update)
    .toHaveAttribute("aria-description", "当前 v1.2.3，可更新至 v1.2.4");
  await update.hover();
  await expect
    .element(page.getByRole("tooltip", { name: "当前 v1.2.3，可更新至 v1.2.4" }))
    .toBeVisible();
  await update.click();
  await expect.element(screen.getByText("正在检查更新", { exact: true })).toBeVisible();
  updateProgress = { stage: "installing" };
  await expect.element(screen.getByRole("progressbar", { name: "正在下载并安装依赖" }))
    .not.toHaveAttribute("aria-valuenow");
  updateProgress = { stage: "downloading", received: 25, total: 100 };
  await expect.element(screen.getByRole("progressbar", { name: "正在下载安装包" }))
    .toHaveAttribute("aria-valuenow", "25");
  await expect.element(screen.getByRole("button", { name: "移除 Agent" })).toBeDisabled();
  pendingUpdate.resolve(updated);
  await expect.element(screen.getByText("v1.2.4", { exact: true })).toBeVisible();
  await expect.element(reminder()).not.toBeInTheDocument();
  await update.click();
  await expect.element(screen.getByText("Agent 已是最新版本", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "移除 Agent" }).click();
  const dialog = page.getByRole("dialog", { name: "移除 Codex？" });
  await expect.element(dialog).toBeVisible();
  expect(removeAcpAgent).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "移除", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Codex", exact: true })).not.toBeInTheDocument();
  expect(updateAcpAgent).toHaveBeenCalledTimes(2);
  expect(removeAcpAgent).toHaveBeenCalledOnce();
  await screen.unmount();
});
it("目录模式保留左右配置布局，添加按钮固定在 Agent 栏底部", async () => {
  await page.viewport(1280, 900);
  const { AcpSettingsPanel } = await import("@codexly/ui/core/acp-settings-panel");
  const { SettingsField, SettingsSelect } =
    await import("../../src/features/settings/components/global-settings-fields.js");
  const data: AcpAgentCatalogPage = {
    agents: [
      {
        engine: "codex",
        name: "Codex",
        description: "",
        installed: true,
        enabled: true,
        detected: true,
        command: "/bin/codex",
        args: [],
        environmentKeys: [],
      },
    ],
  };
  const client = {
    getAcpAgentCatalog: () => Promise.resolve(data),
    installAcpAgent: () => Promise.resolve(data),
    configureAcpAgent: () => Promise.resolve(data),
    getAcpAgent: async () => ({
      engine: "codex" as const,
      protocolVersion: 2,
      authStatus: { kind: "account" as const, label: "已登录" },
      authMethods: [],
    }),
    getAcpDefaults: () =>
      Promise.resolve({ configOptions: [], defaults: {}, unmappedLegacy: [], invalidDefaults: [] }),
    setAcpDefaultConfig: () => Promise.reject(new Error("unused")),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <SettingsSaveFeedbackProvider>
        <div style={{ height: 600 }}>
          <AcpSettingsPanel
            client={client}
            language="zh-CN"
            Field={SettingsField}
            Select={SettingsSelect}
          />
        </div>
      </SettingsSaveFeedbackProvider>
    </QueryClientProvider>,
  );
  await expect
    .element(screen.getByRole("heading", { name: "会话默认配置", exact: true }))
    .toBeVisible();
  const add = screen.getByRole("button", { name: "添加 Agent", exact: true });
  const sidebar = add.element().closest('aside[aria-label="Agent"]');
  const addRect = add.element().getBoundingClientRect();
  const navRect = screen
    .getByRole("navigation", { name: "选择 Agent" })
    .element()
    .getBoundingClientRect();
  expect(sidebar).not.toBeNull();
  expect(addRect.top).toBeGreaterThanOrEqual(navRect.bottom);
  expect(navRect.height).toBeGreaterThan(450);
  expect((sidebar?.getBoundingClientRect().bottom ?? 0) - addRect.bottom).toBeLessThanOrEqual(24);
  expect(document.body.textContent).not.toContain("自动发现此电脑上的 Agent");
  await add.click();
  await expect
    .element(page.getByRole("dialog").getByRole("heading", { name: "添加 Agent", exact: true }))
    .toBeVisible();
  await screen.unmount();
});

it("添加列表仅展示指定五个 Agent，并按产品顺序排列", async () => {
  const { AcpAgentPicker } = await import("@codexly/ui/core/acp-catalog-settings");
  const agents = [
    ["acp-opencode", "OpenCode"], ["acp-codefree-o", "CodeFree O"], ["acp-gemini", "Gemini CLI"],
    ["acp-antigravity-acp", "Google Antigravity"], ["claude", "Claude"], ["codex", "Codex"],
  ].map(([engine, name]) => ({ engine: engine as AgentEngine, name: name!, description: "",
    installed: false, enabled: false, detected: false, environmentKeys: [] }));
  await using screen = await render(<QueryClientProvider client={new QueryClient()}>
    <SettingsSaveFeedbackProvider><AcpAgentPicker language="zh-CN" client={{
      getAcpAgentCatalog: async () => ({ agents }),
    }} onAdded={() => {}} onPendingChange={() => {}} /></SettingsSaveFeedbackProvider>
  </QueryClientProvider>);
  await expect.element(page.getByRole("heading", { name: /Codex/ })).toBeVisible();
  expect([...document.querySelectorAll("h3")].map(n => n.lastChild?.textContent?.trim())).toEqual([
    "Codex", "Claude", "Google Antigravity", "CodeFree O", "OpenCode",
  ]);
  await expect.element(page.getByRole("button", { name: "配置自定义 Agent" })).not.toBeInTheDocument();
  await page.getByRole("searchbox", { name: "搜索 Agent" }).fill("Google");
  expect([...document.querySelectorAll("h3")].map(n => n.lastChild?.textContent?.trim())).toEqual(["Google Antigravity"]);
  await screen.unmount();
});
