import type { AgentEngine } from "@codexly/protocol";
import { Toaster, toast } from "@codexly/ui/core/toaster";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AcpSettingsPanel } from "@codexly/ui/core/acp-settings-panel";
import {
  SettingsField,
  SettingsSelect,
} from "@codexly/workbench/views/global-settings-fields";
import { SettingsSaveFeedbackProvider } from "@codexly/ui/core/settings-save-status";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import type { AcpAgentCatalogPage, AcpAgentCatalogProgress, AcpAgentRegistration } from "@codexly/protocol";
import "../../src/shared/styles/globals.css";
afterEach(() => toast.dismiss());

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
            setupPending: true,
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
      getAcpAgent: vi.fn(async (engine: AgentEngine) => ({
        engine,
        protocolVersion: 2,
        providerConfiguration: true as const,
        ...(baseUrl ? { connection: { source: "application" as const, baseUrl, apiType: "openai", hasCredentials: true } } : {}),
        authStatus: { kind: signedIn ? ("account" as const) : ("none" as const), label: "Google" },
        authMethods: [{ id: "login", name: "Google" }],
      })),
      getAcpDefaults: vi.fn(async () => ({ configOptions: [], defaults: {}, unmappedLegacy: [], invalidDefaults: [] })),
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
    await expect.element(screen.getByText("50%", { exact: true })).toBeVisible();
    installation.resolve();
    await expect
      .element(screen.getByRole("button", { name: "Google Antigravity", exact: true }))
      .toBeVisible();
    const toggle = screen.getByRole("switch", { name: "启用 Google Antigravity" });
    await expect.element(toggle).not.toBeInTheDocument();
    expect(configure).not.toHaveBeenCalled();
    await expect.element(screen.getByText("未登录", { exact: true })).toBeVisible();
    await expect.element(toggle).not.toBeInTheDocument();
    expect(configure).not.toHaveBeenCalled();
    expect(client.getAcpDefaults).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("heading", { name: "会话默认配置", exact: true }))
      .not.toBeInTheDocument();
    expect(install).toHaveBeenCalledExactlyOnceWith(
      "acp-antigravity-acp",
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    if (width === 390) {
      await screen.getByRole("button", { name: "在浏览器中登录" }).click();
    } else {
      await screen.getByRole("combobox", { name: "连接方式", exact: true }).click();
      await page.getByRole("option", { name: "自定义 API", exact: true }).click();
      await screen.getByRole("textbox", { name: "API 地址", exact: true }).fill("https://custom.example/v1");
      await screen.getByRole("button", { name: "保存连接", exact: true }).click();
    }
    await expect.element(screen.getByText("已连接", { exact: true })).toBeVisible();
    await expect.element(toggle).toBeEnabled();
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

it("已安装 Antigravity 显示版本且没有独立升级入口，确认后才从目录移除", async () => {
  await page.viewport(390, 900);
  const data: AcpAgentCatalogPage = {
    agents: [{
      engine: "acp-antigravity-acp", name: "Antigravity", description: "", installed: true, enabled: true,
      detected: true, command: "/bin/agy", environmentKeys: [],
      installedVersion: "1.2.3",
    }],
  };
  const removeAcpAgent = vi.fn(async () => ({ agents: [] }));
  const client = {
    getAcpAgentCatalog: async () => data,
    installAcpAgent: async () => data,
    configureAcpAgent: async () => data,
    removeAcpAgent,
    getAcpAgent: async () => ({ engine: "acp-antigravity-acp" as const, protocolVersion: 2, authMethods: [] }),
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
  await expect.element(update).not.toBeInTheDocument();
  await expect.element(remove).toBeVisible();
  await screen.getByRole("button", { name: "移除 Agent" }).click();
  const dialog = page.getByRole("dialog", { name: "移除 Antigravity？" });
  await expect.element(dialog).toBeVisible();
  expect(removeAcpAgent).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "移除", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Antigravity", exact: true })).not.toBeInTheDocument();
  expect(removeAcpAgent).toHaveBeenCalledOnce();
  await screen.unmount();
});
it("目录模式保留左右配置布局，添加按钮固定在 Agent 栏底部", async () => {
  await page.viewport(1280, 900);
  const { AcpSettingsPanel } = await import("@codexly/ui/core/acp-settings-panel");
  const { SettingsField, SettingsSelect } =
    await import("@codexly/workbench/views/global-settings-fields");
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
  await screen.getByRole("button", { name: "设置连接" }).click();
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

it("添加列表从旧目录中排除非精选项，按产品顺序展示三个精选 Agent", async () => {
  const { AcpAgentPicker } = await import("@codexly/ui/core/acp-catalog-settings");
  const agents = [
    ["acp-opencode", "OpenCode"], ["acp-codefree-o", "CodeFree O"], ["acp-gemini", "Gemini CLI"],
    ["acp-antigravity-acp", "Google Antigravity"], ["codex", "Codex"],
  ].map(([engine, name]) => ({ engine: engine as AgentEngine, name: name!, description: "",
    installed: false, enabled: false, detected: false, environmentKeys: [] }));
  await using screen = await render(<QueryClientProvider client={new QueryClient()}>
    <SettingsSaveFeedbackProvider><AcpAgentPicker language="zh-CN" client={{
      getAcpAgentCatalog: async () => ({ agents }),
    }} onAdded={() => {}} onPendingChange={() => {}} /></SettingsSaveFeedbackProvider>
  </QueryClientProvider>);
  await expect.element(page.getByRole("heading", { name: /Codex/ })).toBeVisible();
  expect([...document.querySelectorAll("h3")].map(n => n.lastChild?.textContent?.trim())).toEqual([
    "Codex", "Google Antigravity", "CodeFree O",
  ]);
  await expect.element(page.getByRole("button", { name: "配置自定义 Agent" })).not.toBeInTheDocument();
  await page.getByRole("searchbox", { name: "搜索 Agent" }).fill("Google");
  expect([...document.querySelectorAll("h3")].map(n => n.lastChild?.textContent?.trim())).toEqual(["Google Antigravity"]);
  await screen.unmount();
});

it("打开停用的 Agent 不读取身份或快照，开关可以直接重新启用", async () => {
  const agent = {
    engine: "codex" as const, name: "Codex", command: "/bin/codex", args: [],
    installed: true, enabled: false, detected: false, description: "", environmentKeys: [],
  };
  const ready = Promise.withResolvers<void>();
  const client = {
    getAcpAgentCatalog: async () => ({ agents: [agent] }),
    installAcpAgent: vi.fn(),
    configureAcpAgent: vi.fn(async (input: AcpAgentRegistration) => {
      await ready.promise;
      return { agents: [{ ...agent, ...input }] };
    }),
    getAcpAgent: vi.fn(),
    getAcpSettingsSnapshot: vi.fn(async () => null),
    refreshAcpSettingsSnapshot: vi.fn(async () => ({
      profile: { engine: agent.engine, protocolVersion: 2, authMethods: [] },
    })),
    getAcpDefaults: vi.fn(),
    setAcpDefaultConfig: vi.fn(),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <AcpSettingsPanel client={client} language="zh-CN" Field={SettingsField} Select={SettingsSelect} />
    </QueryClientProvider>,
  );
  const toggle = screen.getByRole("switch", { name: "启用 Codex" });
  await expect.element(toggle).toBeVisible();
  expect(client.getAcpSettingsSnapshot).not.toHaveBeenCalled();
  expect(client.refreshAcpSettingsSnapshot).not.toHaveBeenCalled();
  expect(client.getAcpAgent).not.toHaveBeenCalled();
  await toggle.click();
  await expect.element(toggle).toBeChecked();
  await expect.element(toggle).toBeDisabled();
  const progress = screen.getByText("正在启用 Codex…");
  await expect.element(progress).toBeVisible();
  expect(client.refreshAcpSettingsSnapshot).not.toHaveBeenCalled();
  ready.resolve();
  await expect.element(screen.getByRole("button", { name: "设置连接" })).toBeVisible();
  expect(client.refreshAcpSettingsSnapshot).not.toHaveBeenCalled();
  expect(client.getAcpAgent).not.toHaveBeenCalled();
  await expect.element(progress).not.toBeInTheDocument();
  await expect.element(toggle).toBeChecked();
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await expect.element(screen.getByRole("heading", { name: "连接配置" })).not.toBeInTheDocument();

  client.configureAcpAgent.mockRejectedValueOnce(new Error("offline"));
  await toggle.click();
  await expect.element(toggle).toBeEnabled();
  expect(client.getAcpAgent).not.toHaveBeenCalled();
  expect(client.refreshAcpSettingsSnapshot).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("heading", { name: "连接配置" })).not.toBeInTheDocument();
  await expect.element(toggle).not.toBeChecked();
  await expect.element(progress).not.toBeInTheDocument();
});

it("打开设置不探测其他待配置助手，选中后本机 API 已有密钥即可启用", async () => {
  const codex = {
    engine: "codex" as const, name: "Codex", command: "/bin/codex", args: [],
    installed: true, enabled: false, setupPending: true, detected: false, description: "", environmentKeys: [],
  };
  const other = { ...codex, engine: "acp-codefree-o" as const, name: "CodeFree O", setupPending: false };
  const client = {
    getAcpAgentCatalog: async () => ({ agents: [codex, other] }),
    installAcpAgent: vi.fn(),
    configureAcpAgent: async () => ({ agents: [{ ...codex, enabled: true, setupPending: false }, other] }),
    getAcpSettingsSnapshot: vi.fn(async () => ({
      profile: {
        engine: codex.engine, protocolVersion: 1, authMethods: [],
        connection: { source: "native" as const, apiType: "openai", baseUrl: "https://gateway.example/v1", hasCredentials: true },
      },
    })),
    refreshAcpSettingsSnapshot: async () => { throw new Error("models unavailable"); },
    getAcpDefaults: vi.fn(),
    setAcpDefaultConfig: vi.fn(),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <AcpSettingsPanel client={client} language="zh-CN" Field={SettingsField} Select={SettingsSelect} />
    </QueryClientProvider>,
  );
  await expect.element(screen.getByText("CodeFree O 已停用，重新启用后可继续使用。")).toBeVisible();
  expect(client.getAcpSettingsSnapshot).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(screen.getByRole("switch", { name: "启用 Codex" })).toBeChecked();
  await expect.element(screen.getByText(/重新检测失败/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "重新检测" })).toBeVisible();
});

it("CodeFree O 安装和快速重装后启用，原地显示连接和会话默认配置", async () => {
  const engine = "acp-codefree-o" as const;
  const agent = { engine, name: "CodeFree O", description: "", detected: false, environmentKeys: [] };
  const available = { agents: [{ ...agent, installed: false, enabled: false }] };
  const installed = { ...agent, installed: true, enabled: false, setupPending: true, command: "/bin/codefree-o-acp" };
  const profile = { engine, protocolVersion: 1, authMethods: [], authStatus: { kind: "account" as const, label: "CodeFree O" } };
  const client = {
    getAcpAgentCatalog: async () => available,
    installAcpAgent: async () => ({ agents: [installed] }),
    configureAcpAgent: async () => ({ agents: [{ ...installed, setupPending: false, enabled: true }] }),
    removeAcpAgent: async () => available,
    getAcpAgent: async () => profile,
    getAcpSettingsSnapshot: async () => null,
    refreshAcpSettingsSnapshot: async () => ({ profile }),
    getAcpDefaults: async () => ({ configOptions: [], defaults: {}, unmappedLegacy: [], invalidDefaults: [] }),
    setAcpDefaultConfig: vi.fn(),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <SettingsSaveFeedbackProvider>
        <TooltipProvider>
          <AcpSettingsPanel client={client} language="zh-CN" Field={SettingsField} Select={SettingsSelect} />
        </TooltipProvider>
      </SettingsSaveFeedbackProvider>
    </QueryClientProvider>,
  );
  const installAndEnable = async () => {
    await screen.getByRole("button", { name: "安装 CodeFree O" }).click();
    const toggle = screen.getByRole("switch", { name: "启用 CodeFree O" });
    await expect.element(toggle).toBeChecked();
    await expect.element(screen.getByRole("heading", { name: "会话默认配置" })).toBeVisible();
    await expect.element(screen.getByText("已连接", { exact: true })).toBeVisible();
  };
  await installAndEnable();
  await screen.getByRole("button", { name: "移除 Agent" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "移除", exact: true }).click();
  await installAndEnable();
});
