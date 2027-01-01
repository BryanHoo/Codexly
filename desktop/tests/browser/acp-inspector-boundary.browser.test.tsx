import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { WorkbenchInspector as Inspector } from "@codexly/workbench/views/workbench-inspector";
import "../../src/shared/styles/globals.css";

it("后台任务在右栏上下文随会话状态更新", async () => {
  const {createTaskStore}=await import("@codexly/client/runtime/task-store");
  const { createResponse } = await import("../../../apps/web/src/features/conversation/runtime/task-store.test-support.js");
  const { changeAppLanguage } = await import("@codexly/workbench/i18n");
  await changeAppLanguage("zh-CN");
  const acpSession = {
    configOptions: [], availableCommands: [], foreground: "idle" as const,
    background: [
      { kind: "terminal" as const, id: "tests", label: "pnpm test", cancellable: true },
      { kind: "tool_call" as const, id: "watcher", label: "监视文件", cancellable: true },
      { kind: "subagent" as const, id: "child", label: "检查变更", cancellable: false },
    ],
  };
  const store=createTaskStore({projectId:"project-1",taskId:"task-1"});
  store.getState().hydrate(createResponse({acpSession}));
  const cancel = vi.fn(async () => ({}));
  const cache = new QueryClient();
  await using screen = await render(
    <QueryClientProvider client={cache}><TooltipProvider>
      <Inspector contextOnly projectId="project-1" taskId="task-1"
        projectName="项目" projectPath="/workspace" projectRootId="root"
        taskStore={store} onCancelAcpBackground={cancel} />
    </TooltipProvider></QueryClientProvider>,
  );
  await expect.element(screen.getByRole("region", { name: "后台任务" })).toBeVisible();
  await expect.element(screen.getByText("pnpm test", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("监视文件", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("检查变更", { exact: true })).toBeVisible();
  const setAccess=(writeAccess:"external"|"writable")=>{
    const response=createResponse({acpSession});
    store.getState().hydrate({...response,snapshot:{...response.snapshot,writeAccess}});
  };
  setAccess("external");
  await expect.element(screen.getByRole("button",{name:"停止 pnpm test"})).not.toBeInTheDocument();
  await expect.element(screen.getByText("pnpm test", { exact: true })).toBeVisible();
  setAccess("writable");
  const stopButton = screen.getByRole("button", { name: "停止 pnpm test" });
  await expect.element(stopButton).toBeVisible();
  expect(stopButton.element().getBoundingClientRect().width).toBeGreaterThanOrEqual(32);
  expect(stopButton.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
  await stopButton.click();
  expect(cancel).toHaveBeenCalledWith({ kind: "terminal", id: "tests" });
  store.getState().hydrate(createResponse({acpSession:{...acpSession,background:[]}}));
  await expect.element(screen.getByRole("region", { name: "后台任务" })).not.toBeInTheDocument();
  await screen.unmount();
  cache.clear();
});

it.each([["light", 260], ["dark", 360]] as const)(
  "%s 主题的 %spx 右栏仅补充具体的回合停止原因",
  async (theme, width) => {
    const { createTaskStore } = await import("@codexly/client/runtime/task-store");
    const { createResponse, createPendingRequest, eventEnvelope, timestamp } = await import("../../../apps/web/src/features/conversation/runtime/task-store.test-support.js");
    const { changeAppLanguage } = await import("@codexly/workbench/i18n");
    const { page } = await import("vitest/browser");
    await changeAppLanguage("zh-CN");
    const running = { id: "turn-running", items: [], status: "running" as const, error: null, startedAt: timestamp, completedAt: null };
    const session = { configOptions: [], availableCommands: [], foreground: "requires_action" as const };
    const plan = { explanation: null, steps: [{ status: "in_progress" as const, text: "验证双端" }] };
    const response = createResponse({
      acpSession: session,
      turns: [running],
      pendingRequests: [createPendingRequest()],
      plan,
      contextUsage: { usedTokens: 95_000, contextWindow: 100_000 },
    });
    const store = createTaskStore({ projectId: "project-1", taskId: "task-1" });
    store.getState().hydrate(response);
    const wrap = (taskId: string) => (
      <TooltipProvider>
        <div style={{ width }}>
          <Inspector contextOnly projectId="project-1" taskId={taskId}
            projectName="项目" projectPath="/workspace" projectRootId="root"
            task={{ turns: [], plan }} taskStore={store} />
        </div>
      </TooltipProvider>
    );
    document.documentElement.dataset.theme = theme;
    try {
      await using screen = await render(wrap("task-1"));
      const details = screen.getByRole("region", { name: "回合详情" });
      const planRegion = screen.getByRole("region", { name: "计划", exact: true });
      await expect.element(planRegion).toBeVisible();
      await expect.element(screen.getByText("验证双端", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("等待操作", { exact: true })).not.toBeInTheDocument();
      await expect.element(screen.getByText("1 项待处理", { exact: true })).not.toBeInTheDocument();
      await expect.element(screen.getByText("上下文窗口", { exact: true })).not.toBeInTheDocument();
      await expect.element(screen.getByRole("progressbar", { name: "计划进度" })).not.toBeInTheDocument();
      await expect.element(details).not.toBeInTheDocument();

      store.getState().applyEvents([
        { ...eventEnvelope(11), type: "turn.completed", turnId: running.id, payload: {
          turn: { ...running, status: "interrupted", stopReason: "max_tokens", completedAt: timestamp },
        } },
      ]);
      await expect.element(details.getByText("已达到 Token 上限", { exact: true })).toBeVisible();
      expect(details.element().scrollWidth).toBeLessThanOrEqual(details.element().clientWidth);
      expect(details.element().querySelector("h3")?.className)
        .toBe(planRegion.element().querySelector("h3")?.className);
      await page.screenshot({ path: `../../test-results/acp-turn-outcome-${theme}.png` });

      const background = { ...running, id: "background", acpBackground: true as const, status: "completed" as const, stopReason: "end_turn", completedAt: timestamp };
      const settled = { ...running, status: "completed" as const, completedAt: timestamp };
      store.getState().hydrate(createResponse({
        acpSession: { ...session, foreground: "idle" },
        turns: [{ ...settled, stopReason: "refusal" }, background],
      }));
      await expect.element(details.getByText("Agent 拒绝继续", { exact: true })).toBeVisible();
      await screen.rerender(wrap("other-task"));
      await expect.element(details).not.toBeInTheDocument();
      await screen.rerender(wrap("task-1"));
      store.getState().hydrate(createResponse({
        acpSession: { ...session, foreground: "idle" },
        turns: [{ ...settled, stopReason: "end_turn" }],
      }));
      await expect.element(details).not.toBeInTheDocument();
      await expect.element(screen.getByRole("region", { name: "任务概览" })).not.toBeInTheDocument();
      await screen.unmount();
    } finally {
      delete document.documentElement.dataset.theme;
    }
  },
);

it("受阻目标只有在会话允许时才能恢复或清除", async () => {
  const { changeAppLanguage } = await import("@codexly/workbench/i18n");
  await changeAppLanguage("zh-CN");
  const resume = vi.fn().mockResolvedValue(undefined);
  const goal = {
    createdAt: "2026-09-04T00:00:00Z", updatedAt: "2026-09-04T00:02:00Z",
    objective: "继续工作", status: "blocked" as const, timeUsedSeconds: 120,
    tokenBudget: null, tokensUsed: 82,
  };
  const wrap = (goalActions: readonly ("resume" | "clear")[]) => (
    <TooltipProvider>
      <Inspector contextOnly projectName="项目" projectPath="/workspace" projectRootId="root"
        task={{ turns: [], goal, goalActions }} onGoalStatusChange={resume} />
    </TooltipProvider>
  );
  await using screen = await render(wrap(["resume"]));
  const toggle = screen.getByRole("button", { name: "恢复目标" });
  const clear = screen.getByRole("button", { name: "清除目标" });
  await expect.element(clear).not.toBeInTheDocument();
  await expect.element(toggle).toBeEnabled();
  await toggle.click();
  expect(resume).toHaveBeenCalledExactlyOnceWith("active");
  await screen.rerender(wrap(["clear"]));
  await expect.element(toggle).not.toBeInTheDocument();
  await expect.element(clear).toBeEnabled();
});
