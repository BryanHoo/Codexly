import type { AcpAgentCatalogPage } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ENGINE_SETUP_KEY } from "@codexly/frontend-core/engine-setup";
import { codexlyClient } from "../../../apps/web/src/features/projects/project-queries.js";
import { nativeClient } from "../../src/features/projects/project-queries.js";
import { AgentRuntimeSetupGate } from "@codexly/ui/core/agent-runtime-setup-gate";
import { productNamePreference } from "@codexly/workbench/product-name-preference";
import { changeAppLanguage } from "@codexly/workbench/i18n";
import { useSelectedEngines } from "@codexly/ui/core/engine-selection";
import { readCachedAcpPreview } from "../../../packages/ui/src/core/acp-preview-cache.js";
import { toast } from "@codexly/ui/core/notifications";
import "../../src/shared/styles/globals.css";
const PRIVATE_KEY = "codexly:acp-engine-setup:v1";
const oldMarker = JSON.stringify({ engines: ["codex"], complete: false });
function Workspace() {
  return <main>已进入工作区：{useSelectedEngines()?.join(",")}</main>;
}
for (const [platform, client] of [
  ["web", codexlyClient],
  ["desktop", nativeClient],
] as const) {
  it(`${platform} 启用和重新启用 CodeFree O 只读本地缓存，确认连接后同步历史`, async () => {
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const agent = {
      engine: "acp-codefree-o" as const,
      name: "CodeFree O",
      description: "",
      installed: true,
      enabled: false,
      detected: true,
      environmentKeys: [],
    };
    const capabilities = vi.spyOn(client, "getCapabilities").mockResolvedValue({
      provider: "codex",
      feedback: { upload: false },
      goals: { clear: false, read: false, update: false },
      skills: { list: false, use: false },
      tasks: { fork: false, list: true, read: true, start: true },
      turns: { compact: false, interrupt: false, review: false, start: true, steer: false },
    });
    const catalog = vi.spyOn(client, "getAcpAgentCatalog").mockResolvedValue({ agents: [agent] });
    const refresh = vi.spyOn(client, "refreshAcpConfigCache").mockResolvedValue(null);
    const read = vi.spyOn(client, "getAcpConfigCache").mockResolvedValue({
      values: { model: "codefree/one" },
      configOptions: [{
        id: "model", name: "Model", type: "select", currentValue: "codefree/one",
        options: [{ value: "codefree/one", name: "One" }],
      }],
    });
    const importHistory = vi.spyOn(client, "importAcpHistory").mockResolvedValue(undefined);
    const taskKey = ["projects", "temporary", "tasks"] as const;
    query.setQueryData(taskKey, []);
    const screen = await render(
      <QueryClientProvider client={query}>
        <AgentRuntimeSetupGate client={client} language="zh-CN" brandPreference={productNamePreference}>
          <Workspace />
        </AgentRuntimeSetupGate>
      </QueryClientProvider>,
    );
    const waitForSelection = async (enabled: boolean) => {
      // 设置开关将保存后的 Agent 目录写回这个缓存，工作台从同一份目录更新选择。
      query.setQueryData<AcpAgentCatalogPage>(["acp-agent-catalog"], {
        agents: [{ ...agent, enabled }],
      });
      await expect.element(screen.getByText(enabled ? "已进入工作区：acp-codefree-o" : "已进入工作区：", { exact: true })).toBeVisible();
    };
    try {
      await screen.getByRole("button", { name: /稍后设置|Set up later|在后台继续|Continue in background/ }).click();
      await expect.element(screen.getByText("已进入工作区：", { exact: true })).toBeVisible();
      await expect.poll(() => query.getQueryState(["acp-agent-catalog"])?.status).toBe("success");
      expect(importHistory).not.toHaveBeenCalled();
      for (const count of [1, 2]) {
        await waitForSelection(true);
        await expect.poll(() => read.mock.calls.length).toBe(count);
        expect(refresh).not.toHaveBeenCalled();
        expect(importHistory).toHaveBeenCalledTimes(count - 1);
        query.setQueryData(["acp-agent-profile", agent.engine], {
          engine: agent.engine, protocolVersion: 1, authMethods: [],
          authStatus: { kind: "account", label: agent.name },
        });
        await expect.poll(() => importHistory.mock.calls.length).toBe(count);
        await expect.poll(() => query.getQueryState(taskKey)?.isInvalidated).toBe(true);
        await expect.poll(() => readCachedAcpPreview(query, "acp-codefree-o")?.values.model).toBe("codefree/one");
        await waitForSelection(false);
        expect(readCachedAcpPreview(query, agent.engine)).toBeUndefined();
        query.setQueryData(taskKey, []);
      }
    } finally {
      await screen.unmount();
      query.clear();
      capabilities.mockRestore();
      catalog.mockRestore();
      read.mockRestore();
      refresh.mockRestore();
      importHistory.mockRestore();
      toast.dismiss();
      localStorage.removeItem(PRIVATE_KEY);
    }
  });

  it(`${platform}：首次等待目录，启用后进入工作区并保留旧记录`, async () => {
    await changeAppLanguage("zh-CN");
    localStorage.setItem(ENGINE_SETUP_KEY, oldMarker);
    localStorage.removeItem(PRIVATE_KEY);
    let query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const failed = vi.spyOn(toast, "warning");
    const pending = Promise.withResolvers<AcpAgentCatalogPage>();
    const capabilities = vi.spyOn(client, "getCapabilities").mockResolvedValue({
      provider: "codex",
      feedback: { upload: false },
      goals: { clear: false, read: false, update: false },
      skills: { list: false, use: false },
      tasks: { fork: false, list: true, read: true, start: true },
      turns: { compact: false, interrupt: true, review: false, start: true, steer: false },
    });
    const catalog = vi
      .spyOn(client, "getAcpAgentCatalog")
      .mockImplementation((options) =>
        options?.cached ? Promise.resolve({ agents: [] }) : pending.promise,
      );
    const liveChecks = () => catalog.mock.calls.filter(([options]) => !options?.cached).length;
    const inspect = vi.spyOn(client, "getAcpAgent");
    const check = vi.spyOn(client, "getAcpDefaults");
    const old = vi.spyOn(client, "getEngineProfile");
    let screen = await render(
      <QueryClientProvider client={query}>
        <AgentRuntimeSetupGate client={client} language="zh-CN" brandPreference={productNamePreference}>
          <Workspace />
        </AgentRuntimeSetupGate>
      </QueryClientProvider>,
    );
    try {
      await expect.element(screen.getByRole("heading", { name: "正在查找 AI 助手" })).toBeVisible();
      await expect.element(screen.getByText("已进入工作区：", { exact: true })).not.toBeInTheDocument();
      expect(inspect).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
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
      await expect
        .element(screen.getByText("已进入工作区：acp-gemini", { exact: true }))
        .toBeVisible();
      expect(liveChecks()).toBe(1);
      expect(old).not.toHaveBeenCalled();
      expect(localStorage.getItem(ENGINE_SETUP_KEY)).toBe(oldMarker);
      await screen.unmount();
      query.clear();
      // 新建查询缓存并重挂载整个入口，模拟刷新后的启动；只保留浏览器持久记录。
      const reloaded = Promise.withResolvers<AcpAgentCatalogPage>();
      catalog.mockImplementation((options) =>
        options?.cached ? pending.promise : reloaded.promise,
      );
      query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      screen = await render(
        <QueryClientProvider client={query}>
          <AgentRuntimeSetupGate client={client} language="zh-CN" brandPreference={productNamePreference}>
            <Workspace />
          </AgentRuntimeSetupGate>
        </QueryClientProvider>,
      );
      await expect.poll(liveChecks).toBe(2);
      reloaded.resolve(await pending.promise);
      await expect
        .element(screen.getByText("已进入工作区：acp-gemini", { exact: true }))
        .toBeVisible();
      expect(JSON.parse(localStorage.getItem(PRIVATE_KEY) ?? "null")).toEqual({
        engines: ["acp-gemini"],
        complete: true,
      });
      expect(localStorage.getItem(ENGINE_SETUP_KEY)).toBe(oldMarker);
      await screen.unmount();
      query.clear();
      // 已完成初始化仍需显示后续检测故障，不能因静默启动而吞掉错误。
      catalog.mockRejectedValue(new Error("检测离线"));
      query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      screen = await render(
        <QueryClientProvider client={query}>
          <AgentRuntimeSetupGate client={client} language="zh-CN" brandPreference={productNamePreference}>
            <Workspace />
          </AgentRuntimeSetupGate>
        </QueryClientProvider>,
      );
      await expect.poll(() => failed.mock.calls.length).toBe(1);
    } finally {
      await screen.unmount();
      query.clear();
      capabilities.mockRestore();
      catalog.mockRestore();
      inspect.mockRestore();
      check.mockRestore();
      old.mockRestore();
      failed.mockRestore();
      toast.dismiss();
      localStorage.removeItem(ENGINE_SETUP_KEY);
      localStorage.removeItem(PRIVATE_KEY);
    }
  });
}
