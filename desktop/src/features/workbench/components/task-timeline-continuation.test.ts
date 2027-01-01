import "@codexly/workbench/i18n";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentTaskSnapshot, AgentTurn } from "@/protocol/index.js";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { describe, expect, it, vi } from "vitest";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import { TaskStoreTimeline } from "@codexly/workbench/views/task-timeline-store";
const snapshot: AgentTaskSnapshot = {
  id: "task", projectId: "project", engine: "acp-fixture", title: "fixture 续跑", pinned: false,
  updatedAt: "2026-10-19T00:00:28Z", status: "idle", pendingRequests: [], turnsNextCursor: null,
  contextUsage: null, goal: null, plan: null,
  settings: { model: "model", reasoningEffort: "high", approvalPolicy: "on-request", approvalsReviewer: "user", sandboxMode: "workspace-write" },
  turns: [],
};

// 桌面虚拟列表在服务端没有视口；显式渲染其行以验证实际回复组件。
vi.mock("@codexly/workbench/views/conversation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@codexly/workbench/views/conversation")>(),
  ConversationList: ({ items, renderItem }: { items: string[]; renderItem: (id: string, index: number) => import("react").ReactNode }) =>
    createElement("div", null, items.map(renderItem)),
}));

// 回归聚焦回复分组，过程分页仍由原生回合身份加载，不在服务端渲染中访问客户端。
vi.mock("@codexly/workbench/views/task-timeline-lazy-process", () => ({
  TurnProcessHistory: ({ turnId }: { turnId: string }) => createElement("div", { "data-process-turn": turnId }),
  EmptyTurnProcessHistory: () => null,
}));

const turns: AgentTurn[] = [0, 1, 2].map((index) => ({
  id: `turn-${index}`,
  startedAt: `2026-10-19T00:00:${String(index * 10).padStart(2, "0")}Z`,
  completedAt: `2026-10-19T00:00:${String(index * 10 + 8).padStart(2, "0")}Z`,
  status: "completed",
  error: null,
  processCursor: `cursor-${index}`,
  items: [
    ...(index === 0
      ? [{ id: "input", type: "message" as const, role: "user" as const, text: "用户问题" }]
      : []),
    {
      id: `answer-${index}`,
      type: "message",
      role: "assistant",
      phase: "final_answer",
      text: `阶段答复${index}`,
    },
  ],
}));

function render(engine: "acp-fixture" | "codex", sourceTurns = turns) {
  const store = createTaskStore(
    { projectId: snapshot.projectId, taskId: snapshot.id },
    {
      checkpoint: { sequence: 0, sessionId: "test" },
      snapshot: { ...snapshot, engine, turns: sourceTurns },
    },
  );
  return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(TaskStoreTimeline, {
    connected: true, store, onOpenFileDiff: () => undefined, onOpenSourceFile: () => undefined,
    onReviewFileChanges: () => undefined, onResolvePendingRequest: () => Promise.resolve(),
  })));
}

describe("native turn presentation", () => {
  it("preserves Codex turn presentation", () => {
    expect(render("codex").match(/data-turn-processing-time/g)).toHaveLength(3);
  });
});

// 异常退出只能恢复终态，可能没有真实结束时间；重新进入和发送“继续”都不能让旧回合重新计时。
describe.each(["codex", "acp-fixture"] as const)("%s recovered turn processing time", (engine) => {
  it.each(["completed", "failed", "interrupted"] as const)(
    "does not invent elapsed time for a %s turn without a completion timestamp",
    (status) => {
      const recovered: AgentTurn = { ...turns[0]!, status, completedAt: null };
      const restored = render(engine, [recovered]);
      expect(restored).not.toContain("<time ");
      expect(restored).toContain('aria-label="展开执行过程"');

      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-10-19T00:01:05Z"));
        const next: AgentTurn = {
          ...turns[0]!,
          id: "continue-turn",
          status: "running",
          startedAt: "2026-10-19T00:01:00Z",
          completedAt: null,
          items: [
            { id: "continue-input", type: "message", role: "user", text: "继续" },
            { id: "continue-answer", type: "message", role: "assistant", text: "继续执行" },
          ],
        };
        const resumed = render(engine, [recovered, next]);
        expect(resumed.match(/<time /g)).toHaveLength(1);
        expect(resumed).toContain('dateTime="PT5S"');
        expect(resumed).toContain('aria-label="展开执行过程"');
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
