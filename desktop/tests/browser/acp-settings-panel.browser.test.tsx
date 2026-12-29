import { EngineSelectionProvider } from "@codexly/ui/core/engine-selection-provider";
import { page } from "vitest/browser";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AcpSettingsPanel } from "@codexly/ui/core/acp-settings-panel";
import { SettingsSaveFeedbackProvider } from "@codexly/ui/core/settings-save-status";
import {
  SettingsField,
  SettingsSelect,
} from "../../src/features/settings/components/global-settings-fields.js";
import type { AcpAgentCatalogPage, AcpDefaults, AgentEngine } from "@codexly/protocol";
import "../../src/shared/styles/globals.css";

it("添加 Agent 时 Codex 图标在明暗主题下跟随名称颜色", async () => {
  const catalog: AcpAgentCatalogPage = {
    agents: [
      {
        engine: "acp-antigravity-acp",
        name: "Google Antigravity",
        description: "",
        installed: true,
        enabled: true,
        detected: true,
        environmentKeys: [],
      },
      {
        engine: "codex",
        name: "Codex",
        description: "",
        installed: false,
        enabled: false,
        detected: false,
        environmentKeys: [],
      },
    ],
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <AcpSettingsPanel
        client={{
          getAcpAgentCatalog: async () => catalog,
          installAcpAgent: vi.fn(),
          configureAcpAgent: vi.fn(),
          getAcpDefaults: vi.fn(),
          setAcpDefaultConfig: vi.fn(),
        }}
        language="zh-CN"
        Field={SettingsField}
        Select={SettingsSelect}
      />
    </QueryClientProvider>,
  );
  await screen.getByRole("button", { name: "添加 Agent", exact: true }).click();
  const name = page.getByRole("dialog").getByRole("heading", { name: "Codex" });
  await expect.element(name).toBeVisible();
  const icon = name.element().querySelector("svg path")!;
  try {
    // 弹窗挂载在 Portal 中，由根节点主题决定图标和名称的实际颜色。
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      expect(getComputedStyle(icon).fill).toBe(getComputedStyle(name.element()).color);
    }
  } finally {
    delete document.documentElement.dataset.theme;
  }
});

const managedAgents = {
  getAcpAgentCatalog: async (): Promise<AcpAgentCatalogPage> => ({
    agents: [
      { engine: "codex" as const, name: "Codex" },
      { engine: "acp-antigravity-acp" as const, name: "Google Antigravity" },
    ].map((agent) => ({
      ...agent, description: "", installed: true, enabled: true, detected: true, environmentKeys: [],
    })),
  }),
  installAcpAgent: vi.fn(),
  configureAcpAgent: vi.fn(),
};

it("只读取选中 Agent，失焦保存完成后才切换", async () => {
  let complete!: (value: AcpDefaults) => void;
  const defaults: AcpDefaults = {
    configOptions: [
      {
        id: "model",
        name: "模型",
        type: "select",
        currentValue: "a",
        options: [
          { value: "a", name: "甲" },
          { value: "b", name: "乙" },
        ],
      },
    ],
    defaults: {},
    unmappedLegacy: [],
    invalidDefaults: [],
  };
  const client = {
    ...managedAgents,
    getAcpAgent: vi.fn(async (engine: AgentEngine) => ({
      engine,
      protocolVersion: 2,
      authStatus: { kind: "account" as const, label: "已登录" },
      authMethods: [{ id: "login", name: "原生登录" }],
    })),
    authenticateAcpAgent: vi.fn(async () => ({})),
    getAcpDefaults: vi.fn(async () => defaults),
    setAcpDefaultConfig: vi.fn(
      () =>
        new Promise<AcpDefaults>((resolve) => {
          complete = resolve;
        }),
    ),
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
  await screen.getByRole("button", { name: "设置连接" }).click();
  const model = screen.getByRole("combobox", { name: "模型", exact: true });
  await expect.element(model).toHaveTextContent("甲");
  expect(client.getAcpAgent.mock.calls.every(([engine]) => engine === "codex")).toBe(true);
  await expect
    .element(screen.getByRole("searchbox", { name: "搜索 Agent" }))
    .not.toBeInTheDocument();
  await expect.element(model).toHaveTextContent("甲");
  await model.click();
  await page.getByRole("option", { name: "乙", exact: true }).click();
  expect(client.setAcpDefaultConfig).not.toHaveBeenCalled();
  await screen.getByRole("heading", { name: "会话默认配置", exact: true }).click();
  await expect.element(model).toBeDisabled();
  await screen.getByRole("button", { name: /Google Antigravity/ }).click();
  expect(client.getAcpAgent.mock.calls.every(([engine]) => engine === "codex")).toBe(true);
  complete({ ...defaults, configOptions: [] });
  await screen.getByRole("button", { name: "设置连接" }).click();
  await expect
    .poll(() => client.getAcpAgent.mock.calls.some(([engine]) => engine === "acp-antigravity-acp"))
    .toBe(true);
  await expect
    .element(screen.getByRole("heading", { name: "Google Antigravity", exact: true }))
    .toBeVisible();
  await screen.unmount();
});

for (const width of [390, 1280])
  for (const theme of ["light", "dark"] as const) {
    it(`ACP 配置在 ${width}px ${theme} 下适配布局且不横向溢出`, async () => {
      await page.viewport(width, 900);
      document.documentElement.style.colorScheme = theme;
      const client = {
        getAcpAgent: vi.fn(async (engine: AgentEngine) => ({
          engine,
          protocolVersion: 2,
          agentInfo: { name: "codex", version: "1.0" },
          authStatus: {
            kind: "account" as const,
            label: "ChatGPT Pro",
            account: { email: "bryan@example.com" },
          },
          authMethods: [{ id: "login", name: "ChatGPT" }],
        })),
        authenticateAcpAgent: vi.fn(async () => ({})),
        getAcpDefaults: vi.fn(async () => ({
          configOptions: [
            {
              id: "model",
              name: "模型",
              type: "select" as const,
              currentValue: "gpt",
              options: [{ value: "gpt", name: "GPT-5.6" }],
            },
            {
              id: "reasoning",
              name: "推理强度",
              type: "select" as const,
              currentValue: "high",
              options: [{ value: "high", name: "High" }],
            },
            {
              id: "mode",
              name: "权限模式",
              type: "select" as const,
              currentValue: "workspace",
              options: [{ value: "workspace", name: "Workspace" }],
            },
          ],
          defaults: {},
          unmappedLegacy: [],
          invalidDefaults: [],
        })),
        setAcpDefaultConfig: vi.fn(),
      };
      await using screen = await render(
        <div className="p-5">
          <QueryClientProvider client={new QueryClient()}>
            <AcpSettingsPanel
              client={client}
              language="zh-CN"
              Field={SettingsField}
              Select={SettingsSelect}
            />
          </QueryClientProvider>
        </div>,
      );
      await expect.element(screen.getByText("v1.0", { exact: true })).toBeVisible();
      const agent = screen
        .getByRole("navigation", { name: "选择 Agent" })
        .element()
        .getBoundingClientRect();
      // 使用真实设置标题验证主从布局与移动端的自然顺序。
      const details = screen
        .getByText("会话默认配置", { exact: true })
        .element()
        .getBoundingClientRect();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
      expect(
        width >= 1024 ? details.left - agent.right : details.top - agent.bottom,
      ).toBeGreaterThan(0);
      await page.screenshot({
        path: `../../test-results/acp-settings-refined-${width}-${theme}.png`,
      });
      await screen.unmount();
      document.documentElement.style.colorScheme = "";
    });
  }

it("保存失败时保留当前 Agent，重试成功后允许切换", async () => {
  const defaults: AcpDefaults = {
    configOptions: [
      {
        id: "model",
        name: "模型",
        type: "select",
        currentValue: "a",
        options: [
          { value: "a", name: "甲" },
          { value: "b", name: "乙" },
        ],
      },
    ],
    defaults: {},
    unmappedLegacy: [],
    invalidDefaults: [],
  };
  const client = {
    ...managedAgents,
    getAcpAgent: vi.fn(async (engine: AgentEngine) => ({
      engine,
      protocolVersion: 2,
      authStatus: { kind: "account" as const, label: "已登录" },
      authMethods: [],
    })),
    authenticateAcpAgent: vi.fn(async () => ({})),
    getAcpDefaults: vi.fn(async () => defaults),
    setAcpDefaultConfig: vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ...defaults, configOptions: [] }),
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
  await screen.getByRole("button", { name: "设置连接" }).click();
  await screen.getByRole("combobox", { name: "模型", exact: true }).click();
  await page.getByRole("option", { name: "乙", exact: true }).click();
  await screen.getByRole("heading", { name: "会话默认配置", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("设置保存失败");
  await screen.getByRole("alert").getByRole("button", { name: "重试", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Google Antigravity/ }).click();
  await expect
    .element(screen.getByRole("heading", { name: "Google Antigravity", exact: true }))
    .toBeVisible();
  await screen.unmount();
});

it("Agent 开关直接更新启用选择，独立于栏目选择且保留已有配置", async () => {
  const data = new Map<string, string>();
  const client = {
    getAcpAgent: vi.fn(async (engine: AgentEngine) => ({
      engine,
      protocolVersion: 2,
      authStatus: { kind: "account" as const, label: "已登录" },
      authMethods: [],
    })),
    getAcpDefaults: vi.fn(async () => ({
      configOptions: [],
      defaults: {},
      unmappedLegacy: [],
      invalidDefaults: [],
    })),
    setAcpDefaultConfig: vi.fn(),
  };
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <EngineSelectionProvider
        engines={["codex", "acp-antigravity-acp"]}
        storage={{
          getItem: (key) => data.get(key) ?? null,
          setItem: (key, value) => {
            data.set(key, value);
          },
        }}
      >
        <AcpSettingsPanel
          client={client}
          language="zh-CN"
          Field={SettingsField}
          Select={SettingsSelect}
        />
      </EngineSelectionProvider>
    </QueryClientProvider>,
  );
  await expect
    .element(screen.getByRole("heading", { name: "连接配置", exact: true }))
    .toBeVisible();
  const toggle = screen.getByRole("switch", { name: "启用 Codex", exact: true });
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await expect.element(screen.getByRole("heading", { name: "Codex", exact: true, level: 2 })).toBeVisible();
  expect(client.getAcpAgent.mock.calls.every(([engine]) => engine === "codex")).toBe(true);
  await toggle.click();
  await expect.element(toggle).toBeChecked();
  expect(client.getAcpAgent.mock.calls.every(([engine]) => engine === "codex")).toBe(true);
  await expect.element(screen.getByRole("heading", { name: "连接配置", exact: true })).toBeVisible();
  expect(client.setAcpDefaultConfig).not.toHaveBeenCalled();
  await screen.unmount();
});
