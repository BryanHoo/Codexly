import { i18n } from "../../../apps/web/src/i18n/i18n.js";
import { i18n as desktopI18n } from "../../src/i18n/i18n.js";
import { createTaskStore } from "../../../apps/web/src/features/conversation/runtime/task-store.js";
import { TaskStoreTimeline } from "../../../apps/web/src/features/workbench/components/task-timeline-store.js";
import { acpSubagentItemPrefix, type AgentItem } from "@codexly/protocol";
import { expect, it } from "vitest";
import { render } from "./render-component.js";
import { TaskSnapshotTimeline as WebTimeline } from "../../../apps/web/src/features/workbench/components/task-timeline.js";
import { TaskSnapshotTimeline as DesktopTimeline } from "../../src/features/workbench/components/task-timeline.js";
import "../../src/shared/styles/globals.css";

const childItems = (sessionId: string, title: string, text: string): AgentItem[] => [
  {
    id: acpSubagentItemPrefix(sessionId),
    type: "acp_subagent",
    sessionId,
    parentSessionId: "session",
    title,
  },
  {
    id: acpSubagentItemPrefix(sessionId) + "acp:message:assistant:shared",
    type: "message",
    role: "assistant",
    text,
  },
];

const snapshot = {
  runtime: "acp" as const,
  engine: "codex" as const,
  id: "task",
  projectId: "project",
  title: "",
  pinned: false,
  updatedAt: "2026-11-22T00:00:00Z",
  status: "idle" as const,
  goal: null,
  plan: null,
  contextUsage: null,
  pendingRequests: [],
  turnsNextCursor: null,
  turns: [
    {
      id: "turn",
      status: "completed" as const,
      error: null,
      startedAt: null,
      completedAt: null,
      items: [
        { id: "answer", type: "message" as const, role: "assistant" as const, text: "根会话答复" },
        ...childItems("first", "第一位审阅者", "第一份审阅结果"),
        ...childItems("second", "第二位审阅者", "第二份审阅结果"),
      ],
    },
  ],
};

it.each([
  ["Web", WebTimeline],
  ["桌面", DesktopTimeline],
] as const)("%s 主时间线展示两个子代理的任务行，正文留在详情", async (_platform, Timeline) => {
  await using screen = await render(
    <div style={{ height: 540 }}>
      <Timeline snapshot={snapshot} />
    </div>,
  );
  await expect.element(screen.getByText("根会话答复")).toBeVisible();
  await expect.element(screen.getByText("第一份审阅结果")).not.toBeInTheDocument();
  await expect.element(screen.getByText("第一位审阅者")).toBeVisible();
  await expect.element(screen.getByText("第二位审阅者")).toBeVisible();
});

it.each([
  ["Web", WebTimeline, i18n],
  ["桌面", DesktopTimeline, desktopI18n],
] as const)("%s 最终答复后完成的单个子代理随执行过程收起，展开可回看", async (_platform, Timeline, locale) => {
  await locale.changeLanguage("zh-CN");
  const turn = snapshot.turns[0]!;
  const items: AgentItem[] = [
    turn.items[0]!,
    {
      type: "acp_subagent", id: acpSubagentItemPrefix("review"),
      sessionId: "review", parentSessionId: "session", title: "独立审阅",
      state: "idle", stopReason: "completed",
    },
  ];
  await using screen = await render(
    <div style={{ height: 540 }}>
      <Timeline snapshot={{ ...snapshot, turns: [{ ...turn, items }] }} />
    </div>,
  );
  const row = screen.getByText(/子代理 · 独立审阅/u);
  await expect.element(screen.getByText("根会话答复")).toBeVisible();
  expect(screen.container.querySelector("[data-subagent]")).toBeNull();
  await screen.getByRole("button", { name: "展开执行过程" }).click();
  await expect.element(row).toBeVisible();
  await screen.getByRole("button", { name: "收起执行过程" }).click();
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(screen.getByText("根会话答复")).toBeVisible();
});

it("父回合结束后，进度原位更新，完成后自动收起并尊重手动展开", async () => {
  await i18n.changeLanguage("zh-CN");
  const card = (id: string, state: string) => ({
    type: "acp_subagent" as const,
    id: acpSubagentItemPrefix(id),
    sessionId: id,
    title: id,
    parentSessionId: "root",
    state,
    ...(state === "idle" ? { stopReason: "end_turn" } : {}),
  });
  const toolId = acpSubagentItemPrefix("审查") + "acp:tool:read";
  const store = createTaskStore(
    { projectId: "project", taskId: "task" },
    {
      checkpoint: { sessionId: "session", sequence: 0 },
      snapshot: {
        ...snapshot,
        turns: [
          {
            ...snapshot.turns[0]!,
            items: [
              card("审查", "running"),
              card("构建", "idle"),
              { id: toolId, type: "tool", name: "读取测试", status: "running" },
              { id: "reply", type: "message", role: "assistant", text: "已提交后台审查" },
            ],
          },
        ],
      },
    },
  );
  await using screen = await render(
    <div style={{ height: 540 }}>
      <TaskStoreTimeline
        connected
        store={store}
        onOpenFileDiff={() => undefined}
        onOpenSourceFile={() => undefined}
        onReviewFileChanges={() => undefined}
        onResolvePendingRequest={async () => undefined}
      />
    </div>,
  );
  const event = {
    version: 2,
    provider: "codex",
    sessionId: "session",
    taskId: "task",
    turnId: "turn",
    timestamp: snapshot.updatedAt,
  } as const;
  const toggle = screen.getByRole("button", { name: /2 个子代理/u });
  await expect.element(screen.getByText("读取测试")).toBeVisible();
  store.getState().applyEvents([
    {
      ...event,
      sequence: 1,
      type: "tool.progress",
      itemId: toolId,
      payload: { message: "正在检查边界条件" },
    },
  ]);
  await expect.element(screen.getByText("正在检查边界条件")).toBeVisible();
  const update = (sequence: number, state: string) => {
    const item = card("审查", state);
    store.getState().applyEvents([
      {
        ...event,
        sequence,
        type: "item.completed",
        itemId: item.id,
        payload: { item },
      },
    ]);
  };
  update(2, "idle");
  await expect.element(toggle).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "展开执行过程" }).click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(toggle).toHaveTextContent("已完成 2");
  await toggle.click();
  update(3, "running");
  await expect.element(toggle).toHaveTextContent("运行中 1");
  update(4, "idle");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("已提交后台审查")).toBeVisible();
});
