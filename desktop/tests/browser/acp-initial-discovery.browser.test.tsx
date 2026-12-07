/// <reference lib="esnext.disposable" />

import { DEFAULT_PRODUCT_NAME } from "@codexly/frontend-core/product-name-preference";
import type { AcpAgentCatalogPage, AcpAgentCatalogProgress } from "@codexly/protocol";
import { useSelectedEngines } from "@codexly/ui/core/engine-selection";
import { Toaster, toast } from "@codexly/ui/core/toaster";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

// 每个启动用例独立验证首次初始化，不能继承其他用例的完成记录。
beforeEach(() => localStorage.removeItem("codexly:acp-engine-setup:v1"));
afterEach(() => {
  toast.dismiss();
  localStorage.removeItem("codexly:acp-engine-setup:v1");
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
  await expect
    .element(screen.getByRole("status", { name: "正在启动…" }))
    .toHaveTextContent(DEFAULT_PRODUCT_NAME);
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
