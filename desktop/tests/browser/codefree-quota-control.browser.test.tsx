import type { ComponentProps } from "react";
import { WorkbenchComposerFooter as WebFooter } from "../../../apps/web/src/features/workbench/components/workbench-composer-footer.js";
import { WorkbenchComposerFooter as DesktopFooter } from "../../src/features/workbench/components/workbench-composer-footer.js";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { page, userEvent } from "vitest/browser";
import "../../src/shared/styles/globals.css";
import { AgentQuotaControl } from "@codexly/ui/core/agent-quota-control";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AcpAgentProfile, CodefreeQuotaView } from "@codexly/protocol";

it("恢复本地账号只显示额度入口，展开后才查询额度", async () => {
  const query = new QueryClient();
  const engine = "acp-codefree-o";
  const profile: AcpAgentProfile = {
    engine, protocolVersion: 1, authMethods: [],
    authStatus: { kind: "account", label: "CodeFree O" },
  };
  const client = {
    getAcpAgent: vi.fn(async () => profile),
    getAcpSettingsSnapshot: async () => ({ profile }),
    getAgentQuota: vi.fn(async () => ({ fiveHour: 20, sevenDay: null, reason: null })),
  };
  await using screen = await render(
    <QueryClientProvider client={query}>
      <AgentQuotaControl engine={engine} client={client} language="zh-CN" />
    </QueryClientProvider>,
  );
  const trigger = screen.getByRole("button", { name: "CodeFree O 剩余额度" });
  await expect.element(trigger).toBeVisible();
  expect(client.getAcpAgent).not.toHaveBeenCalled();
  expect(client.getAgentQuota).not.toHaveBeenCalled();
  await trigger.click();
  await expect.element(screen.getByText("20%")).toBeVisible();
  expect(client.getAgentQuota).toHaveBeenCalledOnce();
});

it.each(["web", "desktop"] as const)(
  "%s 在上下文左侧打开额度卡片，并在原位刷新",
  async (platform) => {
    const resetAt = "2027-01-15T08:00:00.000Z";
    await page.viewport(320, 640);
    const refreshed = Promise.withResolvers<CodefreeQuotaView>();
    const getAgentQuota = vi
      .fn<() => Promise<CodefreeQuotaView>>()
      .mockResolvedValueOnce({
        tier: "L1",
        workdaySchedule: { startTime: "08:30", endTime: "17:30", timeZone: "Asia/Shanghai" },
        fiveHour: 0,
        sevenDay: 82.5,
        sevenDayResetAt: resetAt,
        meters: [{ label: "monthly", remaining: 60, resetAt: "2027-02-01" }],
        reason: null,
      })
      .mockReturnValueOnce(refreshed.promise)
      .mockResolvedValueOnce({ fiveHour: null, sevenDay: null, reason: "OUTSIDE_GRAY_SCOPE" });
    const query = new QueryClient();
    const getAcpAgent = async (): Promise<AcpAgentProfile> => ({
      engine: "acp-codefree-o",
      protocolVersion: 1,
      authMethods: [],
      authStatus: { kind: "account", label: "CodeFree O" },
    });
    query.setQueryData(["acp-agent-profile", "acp-codefree-o"], await getAcpAgent());
    const footerProps = {
      footerVisible: true,
      captureMode: true,
      projectToolsEnabled: false,
      contextUsage: { usedTokens: 100, contextWindow: 1000 },
      acp: {
        quotaControl: (
          <AgentQuotaControl
            engine="acp-codefree-o"
            client={{ getAgentQuota, getAcpAgent }}
            language="zh-CN"
          />
        ),
      },
    };
    const common = { rootControls: null, controls: null, collapsed: false };
    await using screen = await render(
      <QueryClientProvider client={query}>
        {platform === "web" ? (
          <WebFooter {...common} props={footerProps as ComponentProps<typeof WebFooter>["props"]} />
        ) : (
          <DesktopFooter
            {...common}
            props={footerProps as ComponentProps<typeof DesktopFooter>["props"]}
          />
        )}
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: "CodeFree O 剩余额度" });
    await expect.element(trigger).toBeVisible();
    const buttons = document.querySelectorAll(".workbench-status-bar button");
    expect(buttons[0]?.getAttribute("aria-label")).toBe("CodeFree O 剩余额度");
    expect(buttons[0]?.textContent).toBe("");
    expect(buttons[0]?.querySelector("svg")).not.toBeNull();
    expect(buttons[1]?.textContent).toContain("10%");
    expect(getAgentQuota).toHaveBeenCalledOnce();
    await trigger.click();
    await expect
      .element(screen.getByRole("progressbar", { name: "5 小时" }))
      .toHaveAttribute("aria-valuenow", "0");
    await expect
      .element(screen.getByRole("progressbar", { name: "周额度" }))
      .toHaveAttribute("aria-valuenow", "82.5");
    const times = screen.getByText(/^重置时间 /u);
    await expect.element(times.nth(0)).toHaveAttribute("datetime", resetAt);
    await expect.element(times.nth(1)).toHaveTextContent("重置时间 2027-02-01");
    await expect.element(times.nth(2)).not.toBeInTheDocument();
    await expect.element(screen.getByText("L1")).toBeVisible();
    await expect.element(screen.getByText(/工作日 08:30–17:30/u)).toBeVisible();
    const card = screen.getByRole("dialog", { name: "CodeFree O 剩余额度" });
    await expect.element(card).toHaveFocus();
    const bounds = card.element().getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(320);
    const scheme = platform === "web" ? "light" : "dark";
    document.documentElement.dataset.theme = scheme;
    try {
      await page.screenshot({ path: `../../test-results/account-quota-${scheme}.png` });
    } finally {
      delete document.documentElement.dataset.theme;
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
    await trigger.click();
    const refresh = screen.getByRole("button", { name: "刷新额度" });
    await refresh.click();
    await expect.element(refresh).toBeDisabled();
    await expect.element(screen.getByText("82.5%")).toBeVisible();
    refreshed.resolve({ fiveHour: 31, sevenDay: null, reason: null });
    await expect.element(screen.getByText("31%")).toBeVisible();
    await expect.element(screen.getByText("周额度")).not.toBeInTheDocument();
    await expect.element(screen.getByText("L1")).not.toBeInTheDocument();
    await refresh.click();
    await expect.element(trigger).not.toBeInTheDocument();
    await expect.element(card).not.toBeInTheDocument();
    expect(getAgentQuota).toHaveBeenCalledTimes(3);
  },
);

it("Copilot 仅展示实际返回的月度额度，且不限额没有进度条", async () => {
  const engine = "acp-github-copilot-cli";
  const query = new QueryClient();
  const profile: AcpAgentProfile = { engine, protocolVersion: 1, authMethods: [] };
  query.setQueryData(["acp-agent-profile", engine], profile);
  const client = {
    getAcpAgent: async () => profile,
    getAgentQuota: async (): Promise<CodefreeQuotaView> => ({
      fiveHour: null,
      sevenDay: null,
      meters: [
        { label: "premium_interactions", remaining: 40, resetAt: "2027-02-01" },
        { label: "chat", remaining: null, unlimited: true },
        { label: "completions", remaining: null },
      ],
      reason: null,
    }),
  };
  await using screen = await render(
    <QueryClientProvider client={query}>
      <AgentQuotaControl client={client} engine={engine} language="zh-CN" />
    </QueryClientProvider>,
  );
  await screen.getByRole("button", { name: "GitHub Copilot 剩余额度" }).click();
  await expect.element(screen.getByRole("progressbar")).toHaveAccessibleName("月度高级请求");
  await expect.element(screen.getByText("∞", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("不限额")).toBeInTheDocument();
  await expect.element(screen.getByText("月度补全")).not.toBeInTheDocument();
  await expect.element(screen.getByText("5 小时")).not.toBeInTheDocument();
});

it.each(["codex", "acp-fixture"] as const)(
  "%s 随账号登录与自定义 API 切换额度图标",
  async (engine) => {
    const query = new QueryClient();
    const key = ["acp-agent-profile", engine];
    const profile: AcpAgentProfile = { engine, protocolVersion: 1, authMethods: [] };
    const signedIn: AcpAgentProfile = {
      ...profile,
      authStatus: { kind: "account", label: "订阅账号" },
    };
    query.setQueryData(key, { ...profile, authStatus: { kind: "none", label: "未登录" } });
    const client = {
      getAcpAgent: vi.fn(async () => profile),
      getAgentQuota: vi.fn(async () => ({ fiveHour: 40, sevenDay: 60, reason: null })),
    };
    await using screen = await render(
      <QueryClientProvider client={query}>
        <AgentQuotaControl client={client} engine={engine} language="zh-CN" />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: /剩余额度$/u });
    await expect.element(trigger).not.toBeInTheDocument();
    expect(client.getAgentQuota).not.toHaveBeenCalled();
    query.setQueryData(key, signedIn);
    await trigger.click();
    await expect.element(screen.getByText("40%")).toBeVisible();
    query.setQueryData(key, {
      ...signedIn,
      connection: { source: "native", apiType: "openai", hasCredentials: true },
    });
    await expect.element(trigger).not.toBeInTheDocument();
    await expect.element(screen.getByText("40%")).not.toBeInTheDocument();
    query.setQueryData(key, { ...profile, authStatus: { kind: "api_key", label: "API Key" } });
    await expect.element(trigger).not.toBeInTheDocument();
    query.setQueryData(key, signedIn);
    await expect.element(trigger).toBeVisible();
    expect(client.getAgentQuota).toHaveBeenCalledTimes(2);
    await screen.unmount();
    query.clear();
  },
);

it("Antigravity 已登录时也隐藏额度入口", async () => {
  const engine = "acp-antigravity-acp";
  const query = new QueryClient();
  const profile: AcpAgentProfile = {
    engine,
    protocolVersion: 1,
    authMethods: [],
    authStatus: { kind: "account", label: "Antigravity" },
  };
  query.setQueryData(["acp-agent-profile", engine], profile);
  const client = {
    getAcpAgent: vi.fn(async () => profile),
    getAgentQuota: vi.fn(async () => ({ fiveHour: null, sevenDay: null, reason: "UNSUPPORTED" })),
  };
  await using screen = await render(
    <QueryClientProvider client={query}>
      <AgentQuotaControl client={client} engine={engine} language="zh-CN" />
    </QueryClientProvider>,
  );
  await expect.element(screen.getByRole("button", { name: /剩余额度$/u })).not.toBeInTheDocument();
  await screen.unmount();
  query.clear();
});

it("额度查询中切换界面语言时沿用原请求", async () => {
  const query = new QueryClient();
  const engine = "acp-codefree-o";
  const profile: AcpAgentProfile = {
    engine,
    protocolVersion: 1,
    authMethods: [],
    authStatus: { kind: "account", label: "CodeFree O" },
  };
  query.setQueryData(["acp-agent-profile", engine], profile);
  const pending = Promise.withResolvers<CodefreeQuotaView>();
  const client = {
    getAcpAgent: async () => profile,
    getAgentQuota: vi.fn((_engine: string, _options: { signal: AbortSignal }) => pending.promise),
  };
  const control = (language: string) => (
    <QueryClientProvider client={query}>
      <AgentQuotaControl client={client} engine={engine} language={language} />
    </QueryClientProvider>
  );
  await using screen = await render(control("zh-CN"));
  await expect.poll(() => client.getAgentQuota.mock.calls.length).toBe(1);
  const signal = client.getAgentQuota.mock.calls[0]?.[1].signal;

  await screen.rerender(control("en-US"));
  await expect.element(screen.getByRole("button", { name: "CodeFree O remaining quota" })).not.toBeInTheDocument();
  pending.resolve({ fiveHour: 42, sevenDay: null, reason: null });
  await screen.getByRole("button", { name: "CodeFree O remaining quota" }).click();
  await expect.element(screen.getByRole("progressbar", { name: "5 hours" })).toHaveAttribute(
    "aria-valuenow",
    "42",
  );
  expect(client.getAgentQuota).toHaveBeenCalledOnce();
  expect(signal?.aborted).toBe(false);
  await userEvent.keyboard("{Escape}");
  expect(signal?.aborted).toBe(false);
  query.clear();
});
