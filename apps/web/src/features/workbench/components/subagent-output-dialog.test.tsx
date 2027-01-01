import { createElement } from "react";
import { subagentIndex } from "@codexly/frontend-core/subagents";
import { acpSubagentItemPrefix } from "@codexly/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import type { ProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import { SubagentOutputDialog } from "@codexly/workbench/views/subagent-output-dialog";
import { i18n } from "@codexly/workbench/i18n";

const { runtimeMock } = vi.hoisted(() => ({ runtimeMock: vi.fn() }));
vi.mock("@codexly/client/runtime/use-task-runtime", () => ({ useTaskRuntime: runtimeMock }));
vi.mock("@codexly/workbench/views/task-timeline", () => ({
  TaskTimeline: () => createElement("div", { "data-legacy-timeline": "" }),
}));

const makeStore = (taskId: string, embedded: boolean) =>
  createTaskStore(
    { projectId: "project", taskId },
    {
      checkpoint: { sequence: 0, sessionId: "session" },
      snapshot: {
        id: taskId,
        projectId: "project",
        title: "研究缓存",
        pinned: false,
        status: "running",
        updatedAt: "2026-10-29T00:00:00Z",
        pendingRequests: [],
        contextUsage: null,
        goal: null,
        plan: null,
        turnsNextCursor: null,
        settings: {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          model: "test-model",
          reasoningEffort: "high",
          sandboxMode: "workspace-write",
        },
        turns: [
          {
            id: "turn",
            status: "running",
            startedAt: "2026-10-29T00:00:00Z",
            completedAt: null,
            error: null,
            items: embedded
              ? [
                  {
                    id: "spawn",
                    type: "tool",
                    name: "agent/spawn",
                    status: "running",
                    input: { prompt: "检查缓存", model: "test-model" },
                    output: {
                      parentTaskId: "parent",
                      agents: [{ taskId: "child", nickname: "研究员", status: "running" }],
                      turn: {
                        id: "embedded",
                        status: "running",
                        items: [
                          { id: "embedded", type: "message", role: "user", text: "检查缓存" },
                        ],
                      },
                    },
                  },
                ]
              : [
                  { id: "user", type: "message", role: "user", text: "检查缓存" },
                  {
                    id: "read",
                    type: "tool",
                    name: "read_file",
                    status: "completed",
                    output: "cache key",
                  },
                ],
          },
        ],
      },
    },
  );

describe("右栏子代理输出", () => {
  beforeEach(async () => {
    runtimeMock.mockReset();
    await i18n.changeLanguage("zh-CN");
  });
  it("子线程不可用时保留已知结论，长指令与原始委派记录按需展开", () => {
    runtimeMock.mockReturnValue({ error: new Error("missing"), metadata: null });
    const html = renderToStaticMarkup(
      createElement(SubagentOutputDialog, {
        onClose: vi.fn(),
        projectId: "project",
        projectRuntime: {} as ProjectRuntimeManager,
        selection: {
          taskId: "child",
          status: "failed",
          nickname: "日志审阅",
          message: "缺少构建日志",
          prompt: "长指令".repeat(150),
          operations: [
            {
              key: "operation",
              item: {
                type: "tool",
                id: "spawn",
                name: "agent/spawn",
                status: "completed",
                input: { prompt: "原始输入" },
              },
            },
          ],
        },
      }),
    );
    expect(html).toContain("无法加载子代理输出");
    expect(html).toContain("日志审阅");
    expect(html).toContain("缺少构建日志");
    expect(html).toContain("委派任务");
    expect(html).toContain("查看委派记录");
    expect(html).not.toContain("长指令");
    expect(html).not.toContain("原始输入");
  });

  it.each([false, true])("共用操作详情弹窗与结构化 Trace（内嵌：%s）", (embedded) => {
    const store = makeStore(embedded ? "parent" : "child", embedded);
    runtimeMock.mockReturnValue({
      error: null,
      isPending: false,
      metadata: store.getState().snapshotMetadata,
      store,
      hasOlderHistory: false,
      isLoadingOlderHistory: false,
      olderHistoryError: null,
      loadOlderHistory: vi.fn(),
    });
    const html = renderToStaticMarkup(
      createElement(SubagentOutputDialog, {
        onClose: vi.fn(),
        projectId: "project",
        projectRuntime: {} as ProjectRuntimeManager,
        selection: {
          taskId: "child",
          status: "running",
          ...(embedded ? { embedded: { parentTaskId: "parent", itemId: "spawn" } } : {}),
        },
      }),
    );
    expect(html).toContain("agent-operation-detail-dialog");
    expect(html).toContain('data-subagent-details=""');
    expect(html).toContain('data-subagent-steps=""');
    expect(html).not.toContain("message-scroller-viewport");
    expect(html.match(/检查缓存/gu)).toHaveLength(1);
    expect(runtimeMock.mock.calls[0]?.[1]).toBe(embedded ? "parent" : "child");
  });

  it("Codex 重连后只展示本次委派的执行记录，保留其后台续写", () => {
    const snapshot = makeStore("parent", false).getState().reconstructSnapshot();
    const turn = snapshot?.turns[0];
    const user = turn?.items[0];
    if (!snapshot || !turn || !user) throw new Error("Missing fixture");
    const prefix = acpSubagentItemPrefix("leaf");
    const turns = ["旧委派", "后台追加", "新委派"].map((text, index) => ({
      ...turn,
      id: text,
      items: [
        ...(index === 1 ? [] : [user]),
        {
          id: prefix,
          type: "acp_subagent" as const,
          sessionId: "leaf",
          parentSessionId: "root",
          state: "idle",
          stopReason: "completed",
        },
        { id: prefix + "reply", type: "message" as const, role: "assistant" as const, text },
      ],
    }));
    const store = createTaskStore(
      { projectId: "project", taskId: "parent" },
      {
        checkpoint: { sequence: 0, sessionId: "session" },
        snapshot: { ...snapshot, engine: "codex", turns },
      },
    );
    runtimeMock.mockReturnValue({ error: null, metadata: snapshot, store });
    const html = subagentIndex(store.getState()).roots.map((selection) =>
      renderToStaticMarkup(
        <SubagentOutputDialog
          selection={selection}
          projectId="project"
          projectRuntime={{} as ProjectRuntimeManager}
          onClose={vi.fn()}
        />,
      ),
    );
    expect(html[0]).toContain("旧委派");
    expect(html[0]).toContain("后台追加");
    expect(html[0]).not.toContain("新委派");
    expect(html[1]).toContain("新委派");
    expect(html[1]).not.toContain("旧委派");
    expect(html[1]).not.toContain("后台追加");
  });

  it("独立子线程只渲染最近50条记录，同时保留一次初始任务", () => {
    const initialStore = makeStore("child", false);
    const snapshot = initialStore.getState().reconstructSnapshot();
    if (!snapshot?.turns[0]) throw new Error("Missing fixture turn");
    const initialMessage = snapshot.turns[0].items[0];
    if (!initialMessage) throw new Error("Missing initial message");
    const store = createTaskStore(
      { projectId: "project", taskId: "child" },
      {
        checkpoint: { sequence: 0, sessionId: "session" },
        snapshot: {
          ...snapshot,
          turns: [
            {
              ...snapshot.turns[0],
              items: [
                initialMessage,
                ...Array.from({ length: 60 }, (_, index) => ({
                  id: `step-${String(index)}`,
                  type: "tool" as const,
                  name: `read-${String(index)}`,
                  status: "completed" as const,
                })),
              ],
            },
          ],
        },
      },
    );
    const reconstruct = vi.spyOn(store.getState(), "reconstructSnapshot");
    runtimeMock.mockReturnValue({
      error: null,
      isPending: false,
      metadata: store.getState().snapshotMetadata,
      store,
      hasOlderHistory: false,
    });
    const html = renderToStaticMarkup(
      createElement(SubagentOutputDialog, {
        onClose: vi.fn(),
        projectId: "project",
        projectRuntime: {} as ProjectRuntimeManager,
        selection: { taskId: "child", status: "running" },
      }),
    );
    expect(html.match(/data-slot="trace-collapsible"/gu)).toHaveLength(50);
    expect(html.match(/检查缓存/gu)).toHaveLength(1);
    expect(reconstruct).not.toHaveBeenCalled();
  });

  it("摘要只保留初始任务时仍能打开独立子线程的过程历史", () => {
    const snapshot = makeStore("child", false).getState().reconstructSnapshot();
    const turn = snapshot?.turns[0];
    const initialMessage = turn?.items[0];
    if (!snapshot || !turn || !initialMessage) throw new Error("Missing fixture");
    const store = createTaskStore(
      { projectId: "project", taskId: "child" },
      {
        checkpoint: { sequence: 0, sessionId: "session" },
        snapshot: {
          ...snapshot,
          turns: [{ ...turn, processCursor: "older-process", items: [initialMessage] }],
        },
      },
    );
    runtimeMock.mockReturnValue({
      error: null,
      isPending: false,
      metadata: store.getState().snapshotMetadata,
      store,
      hasOlderHistory: false,
    });
    const html = renderToStaticMarkup(
      createElement(SubagentOutputDialog, {
        onClose: vi.fn(),
        projectId: "project",
        projectRuntime: {} as ProjectRuntimeManager,
        selection: { taskId: "child", status: "running" },
      }),
    );
    expect(html).toContain(i18n.t("timeline.loadMoreProcess", { ns: "conversation" }));
    expect(html.match(/检查缓存/gu)).toHaveLength(1);
  });
});
