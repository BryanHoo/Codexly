import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentTaskSnapshotResponse } from "@/protocol/index.js";
import { describe, expect, it, vi } from "vitest";
import { render } from "../../../tests/browser/render-component.js";
import { i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../shared/components/core/tooltip.js";
import { HistoryTaskTimeline } from "@codexly/workbench/views/history-task-timeline";
import { createTaskItemKey } from "@codexly/client/runtime/task-store";
import "../../shared/styles/globals.css";
import "@codexly/ui/core/workbench.css";
const { readTask } = vi.hoisted(() => ({ readTask: vi.fn() }));
vi.mock("@codexly/workbench/views/project-context-state", async (importOriginal) => ({
  ...await importOriginal(),
  useProjectData: () => ({ client: { readTask } }),
}));

function historyPage(answer = "中文关键词"): AgentTaskSnapshotResponse {
  return {
    checkpoint: { sequence: 0, sessionId: "s" },
    snapshot: {
      id: "task",
      projectId: "project",
      title: "Task",
      pinned: false,
      contextUsage: null,
      goal: null,
      plan: null,
      pendingRequests: [],
      status: "idle",
      updatedAt: "2026-09-15T00:00:00Z",
      turnsNextCursor: "older",
      settings: {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        sandboxMode: "workspace-write",
      },
      turns: Array.from({ length: 20 }, (_, index) => ({
        id: `turn-${index}`,
        status: "completed" as const,
        error: null,
        startedAt: "2026-09-15T00:00:00Z",
        completedAt: "2026-09-15T00:01:00Z",
        items: [
          {
            id: `user-${index}`,
            type: "message" as const,
            role: "user" as const,
            text: `第 ${index} 个问题`,
          },
          {
            id: `assistant-${index}`,
            type: "message" as const,
            role: "assistant" as const,
            phase: "commentary" as const,
            text: `第 ${index} 个答复，${answer}需要高亮。\n\n${"用于验证历史滚动位置。".repeat(15)}`,
          },
          {
            id: `steer-${index}`,
            type: "message" as const,
            role: "user" as const,
            text: `第 ${index} 个追加指令`,
          },
          {
            id: `final-${index}`,
            type: "message" as const,
            role: "assistant" as const,
            phase: "final_answer" as const,
            text: `第 ${index} 个最终答复`,
          },
        ],
      })),
    },
  };
}

describe("history search location", () => {
  it("reads only the cursor page and scrolls to a highlighted assistant message", async () => {
    await i18n.changeLanguage("zh-CN");
    // 在观察到加载状态后才交付分页数据，确保异步定位覆盖不依赖机器速度。
    let resolvePage!: (page: AgentTaskSnapshotResponse) => void;
    const pendingPage = new Promise<AgentTaskSnapshotResponse>((resolve) => {
      resolvePage = resolve;
    });
    readTask.mockReturnValueOnce(pendingPage);
    const location = {
      projectId: "project",
      taskId: "task",
      turnId: "turn-2",
      itemId: "assistant-2",
      turnCursor: "inclusive-turn-2",
      query: "中文关键词",
      snippet: "中文关键词需要高亮",
      snippetMatchRange: { start: 0, end: 5 },
    };
    await using screen = await render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TooltipProvider>
          <div style={{ height: 500, display: "flex", flexDirection: "column" }}>
            <HistoryTaskTimeline location={location} />
          </div>
        </TooltipProvider>
      </QueryClientProvider>,
    );
    await expect.element(screen.getByRole("button", { name: "返回最新消息" })).toBeVisible();
    await expect.element(screen.getByRole("status")).toBeVisible();
    resolvePage(historyPage("中文**关键词**"));
    // 这是异步查询、虚拟列表定位和高亮的功能校验，沿用浏览器用例的五秒就绪预算。
    await vi.waitFor(
      () => {
        const anchor = document.querySelector<HTMLElement>('[data-search-match="true"]');
        expect(anchor?.dataset["conversationAnchor"]).toBe(
          createTaskItemKey("turn-2", "assistant-2"),
        );
        const viewport = screen.getByRole("log").element().getBoundingClientRect();
        const bounds = anchor!.getBoundingClientRect();
        expect(bounds.top).toBeGreaterThanOrEqual(viewport.top - 10);
        expect(bounds.top).toBeLessThan(viewport.bottom);
      },
      { timeout: 5_000 },
    );
    const marked = document.querySelector<HTMLElement>('[data-search-match="true"]')!;
    // 同一次命中跨越 Markdown 加粗产生的两个文本节点。
    await expect
      .poll(() =>
        Array.from(CSS.highlights.get("global-search-match") ?? [], (range) =>
          range instanceof Range ? range.cloneContents().textContent : null,
        ),
      )
      .toContain("中文关键词");
    expect(getComputedStyle(marked).outlineStyle).toBe("none");
    expect(getComputedStyle(marked).boxShadow).not.toBe("none");
    expect(readTask).toHaveBeenCalledTimes(1);
    expect(readTask).toHaveBeenCalledWith("project", "task", {
      cursor: "inclusive-turn-2",
      summary: true,
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ["indexed-assistant-2", "assistant-2", "中文关键词需要高亮"],
    ["steer-2", "steer-2", "第 2 个追加指令"],
  ])(
    "expands the matching process for %s without expanding other turns",
    async (itemId, expected, snippet) => {
      await i18n.changeLanguage("zh-CN");
      readTask.mockResolvedValue(historyPage());
      const location = {
        projectId: "project",
        taskId: "task",
        turnId: "turn-2",
        itemId,
        turnCursor: "inclusive-turn-2",
        query: snippet.slice(0, 5),
        snippet,
        snippetMatchRange: { start: 0, end: 5 },
      };
      await using screen = await render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <TooltipProvider>
            <div style={{ height: 500, display: "flex", flexDirection: "column" }}>
              <HistoryTaskTimeline location={location} />
            </div>
          </TooltipProvider>
        </QueryClientProvider>,
      );

      await vi.waitFor(
        () => {
          expect(screen.getByRole("alert").query()).toBeNull();
          expect(
            document.querySelector<HTMLElement>('[data-search-match="true"]')?.dataset[
              "conversationAnchor"
            ],
          ).toBe(createTaskItemKey("turn-2", expected));
        },
        { timeout: 5_000 },
      );
      expect(screen.getByRole("button", { name: "收起执行过程" }).all()).toHaveLength(1);
      await screen.getByRole("button", { name: "收起执行过程" }).click();
      await expect.poll(() => document.querySelector('[data-search-match="true"]')).toBeNull();
    },
  );
});
