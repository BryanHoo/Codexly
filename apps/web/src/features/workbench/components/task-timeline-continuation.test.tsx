import type { AgentTurn } from "@codexly/protocol";
import { describe, expect, it, vi } from "vitest";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import { TaskStoreTimeline } from "@codexly/workbench/views/task-timeline-store";
import { renderToStaticMarkup, snapshot } from "./task-timeline.test-support.js";

// 回归聚焦回复分组，过程分页仍由原生回合身份加载，不在服务端渲染中访问客户端。
vi.mock("@codexly/workbench/views/task-timeline-lazy-process", () => ({
  TurnProcessHistory: ({ turnId }: { turnId: string }) => <div data-process-turn={turnId} />,
  EmptyTurnProcessHistory: () => null,
}));

const turns: AgentTurn[] = [0, 1, 2].map((index) => ({
  id: `turn-${String(index)}`,
  startedAt: `2026-10-19T00:00:${String(index * 10).padStart(2, "0")}Z`,
  completedAt: `2026-10-19T00:00:${String(index * 10 + 8).padStart(2, "0")}Z`,
  status: "completed",
  error: null,
  processCursor: `cursor-${String(index)}`,
  items: [
    ...(index === 0
      ? [{ id: "input", type: "message" as const, role: "user" as const, text: "用户问题" }]
      : []),
    {
      id: `answer-${String(index)}`,
      type: "message",
      role: "assistant",
      phase: "final_answer",
      text: `阶段答复${String(index)}`,
    },
  ],
}));

const firstTurn = turns[0];
const thirdTurn = turns[2];
if (firstTurn === undefined || thirdTurn === undefined)
  throw new Error("Missing regression fixture");

function render(engine: "acp-fixture" | "codex", sourceTurns = turns) {
  const store = createTaskStore(
    { projectId: snapshot.projectId, taskId: snapshot.id },
    {
      checkpoint: { sequence: 0, sessionId: "test" },
      snapshot: { ...snapshot, engine, turns: sourceTurns },
    },
  );
  return renderToStaticMarkup(
    <TaskStoreTimeline
      connected
      store={store}
      onOpenFileDiff={() => undefined}
      onOpenSourceFile={() => undefined}
      onReviewFileChanges={() => undefined}
      onResolvePendingRequest={() => Promise.resolve()}
    />,
  );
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
      const recovered: AgentTurn = { ...firstTurn, status, completedAt: null };
      const restored = render(engine, [recovered]);
      expect(restored).not.toContain("<time ");
      expect(restored).toContain('aria-label="展开执行过程"');

      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-10-19T00:01:05Z"));
        const next: AgentTurn = {
          ...firstTurn,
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
