import { describe, expect, it, vi } from "vitest";
import type { RuntimeTaskSnapshot } from "@codexly/client/runtime/task-runtime";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import { TaskTimeline } from "@codexly/workbench/views/task-timeline";
import {
  renderToStaticMarkup,
  completedTurn,
  snapshot,
  unpaginatedRuntime,
} from "./task-timeline.test-support.js";

describe("task timeline submission", () => {
  it.each([false, true])(
    "keeps exactly one running indicator after follow-up input (async answer: %s)",
    (asyncAnswer) => {
      // 同一运行回合追加用户输入后，即使还没有新的助手输出，尾部也必须保留运行提示。
      for (const stage of [
        "before-input",
        "awaiting-output",
        "assistant-resumed",
        "completed",
        "failed",
        "interrupted",
      ] as const) {
        const finished = stage === "completed" || stage === "failed" || stage === "interrupted";
        const turn: RuntimeTaskSnapshot["turns"][number] = {
          ...completedTurn,
          status: finished ? stage : "running",
          completedAt: finished ? completedTurn.completedAt : null,
          items: [
            { id: "initial", type: "message", role: "user", text: "执行任务" },
            {
              id: "previous-output",
              type: "message",
              role: "assistant",
              text: "正在处理",
              ...(asyncAnswer ? { questions: [{ title: "选择执行方式", options: ["继续"] }] } : {}),
            },
            ...(stage === "before-input"
              ? []
              : [
                  {
                    id: "follow-up",
                    type: "message" as const,
                    role: "user" as const,
                    text: asyncAnswer ? "选择继续" : "补充执行要求",
                  },
                ]),
            ...(stage === "assistant-resumed"
              ? [
                  {
                    id: "resumed-output",
                    type: "message" as const,
                    role: "assistant" as const,
                    text: "继续执行",
                  },
                ]
              : []),
          ],
        };
        const store = createTaskStore(
          { projectId: snapshot.projectId, taskId: snapshot.id },
          {
            checkpoint: { sequence: 1, sessionId: "follow-up" },
            snapshot: { ...snapshot, status: finished ? "idle" : "running", turns: [turn] },
          },
        );
        const markup = renderToStaticMarkup(
          <TaskTimeline
            projectId={snapshot.projectId}
            taskId={snapshot.id}
            runtime={{
              ...unpaginatedRuntime,
              connectionState: "connected",
              error: null,
              isPending: false,
              store,
            }}
          />,
        );
        expect(markup.match(/aria-label="AI 回复正在运行"/gu) ?? [], stage).toHaveLength(
          finished ? 0 : 1,
        );
        expect(markup.match(/data-turn-processing-time=""/gu) ?? [], stage).toHaveLength(1);
      }
    },
  );

  it("shows a pending user prompt before the response and avoids duplication after the user item", () => {
    const pendingPrompt = { files: [], skills: [], text: "待发送消息" };
    const emptyStore = createTaskStore(
      { projectId: snapshot.projectId, taskId: snapshot.id },
      { checkpoint: { sequence: 0, sessionId: "pending" }, snapshot: { ...snapshot, turns: [] } },
    );
    const runtime = {
      ...unpaginatedRuntime,
      connectionState: "connected" as const,
      error: null,
      isPending: false,
    };
    const pendingMarkup = renderToStaticMarkup(
      <TaskTimeline
        projectId={snapshot.projectId}
        runtime={{ ...runtime, store: emptyStore }}
        pendingPrompt={pendingPrompt}
        submissionStartedAt="2026-07-24T00:01:00.000Z"
        taskId={snapshot.id}
      />,
    );
    expect(pendingMarkup).toContain("待发送消息");
    expect(pendingMarkup.match(/aria-label="AI 回复正在运行"/gu)).toHaveLength(1);

    const turnId = "turn-pending";
    const confirmedStore = createTaskStore(
      { projectId: snapshot.projectId, taskId: snapshot.id },
      {
        checkpoint: { sequence: 1, sessionId: "pending" },
        snapshot: {
          ...snapshot,
          status: "running",
          turns: [
            {
              id: turnId,
              status: "running",
              startedAt: snapshot.updatedAt,
              completedAt: null,
              error: null,
              items: [
                { id: "user-pending", role: "user", text: pendingPrompt.text, type: "message" },
              ],
            },
          ],
        },
      },
    );
    const confirmedMarkup = renderToStaticMarkup(
      <TaskTimeline
        projectId={snapshot.projectId}
        runtime={{ ...runtime, store: confirmedStore }}
        pendingPrompt={pendingPrompt}
        submissionStartedAt="2026-07-24T00:01:00.000Z"
        submissionTurnId={turnId}
        taskId={snapshot.id}
      />,
    );
    expect(confirmedMarkup.split("待发送消息")).toHaveLength(2);
    expect(confirmedMarkup.match(/aria-label="AI 回复正在运行"/gu)).toHaveLength(1);
  });

  it("keeps the user prompt visible in a new chat and when assistant output arrives first", () => {
    const pendingPrompt = { files: [], skills: [], text: "立即展示的消息" };
    const newChatMarkup = renderToStaticMarkup(
      <TaskTimeline
        onProjectChange={() => undefined}
        projectId={snapshot.projectId}
        projects={[]}
        pendingPrompt={pendingPrompt}
        submissionStartedAt="2026-07-24T00:01:00.000Z"
      />,
    );
    expect(newChatMarkup).toContain(pendingPrompt.text);
    expect(newChatMarkup.match(/aria-label="AI 回复正在运行"/gu)).toHaveLength(1);

    const turnId = "assistant-first";
    const store = createTaskStore(
      { projectId: snapshot.projectId, taskId: snapshot.id },
      {
        checkpoint: { sequence: 1, sessionId: "pending" },
        snapshot: {
          ...snapshot,
          status: "running",
          turns: [
            {
              id: turnId,
              status: "running",
              startedAt: snapshot.updatedAt,
              completedAt: null,
              error: null,
              items: [
                { id: "assistant-first-item", role: "assistant", text: "处理中", type: "message" },
              ],
            },
          ],
        },
      },
    );
    const markup = renderToStaticMarkup(
      <TaskTimeline
        projectId={snapshot.projectId}
        runtime={{
          ...unpaginatedRuntime,
          connectionState: "connected",
          error: null,
          isPending: false,
          store,
        }}
        pendingPrompt={pendingPrompt}
        submissionStartedAt="2026-07-24T00:01:00.000Z"
        submissionTurnId={turnId}
        taskId={snapshot.id}
      />,
    );
    expect(markup.split(pendingPrompt.text)).toHaveLength(2);
  });

  it("stops the local submission timer when a completed Snapshot has no assistant item", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T00:01:05.000Z"));
    try {
      const intermediateSnapshot: RuntimeTaskSnapshot = {
        ...snapshot,
        turns: [
          ...snapshot.turns,
          {
            completedAt: "2026-07-24T00:01:01.000Z",
            error: null,
            id: "turn-completed-without-output",
            items: [
              {
                id: "submitted-user-turn-completed-without-output",
                role: "user",
                text: "继续排查运行提示",
                type: "message",
              },
            ],
            startedAt: "2026-07-24T00:01:00.000Z",
            status: "completed",
          },
        ],
      };
      const store = createTaskStore(
        { projectId: snapshot.projectId, taskId: snapshot.id },
        {
          checkpoint: { sequence: 2, sessionId: "runtime-1" },
          snapshot: intermediateSnapshot,
        },
      );

      const markup = renderToStaticMarkup(
        <TaskTimeline
          projectId={snapshot.projectId}
          runtime={{
            ...unpaginatedRuntime,
            connectionState: "connected",
            error: null,
            isPending: false,
            store,
          }}
          submissionStartedAt="2026-07-24T00:01:00.000Z"
          submissionTurnId="turn-completed-without-output"
          taskId={snapshot.id}
        />,
      );

      expect(markup).not.toContain("5s");
      expect(markup).not.toContain('aria-label="AI 回复正在运行"');
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands the timer to the Turn after its first assistant item arrives", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T00:01:05.000Z"));
    try {
      const runningSnapshot: RuntimeTaskSnapshot = {
        ...snapshot,
        status: "running",
        turns: [
          {
            completedAt: null,
            error: null,
            id: "turn-with-output",
            items: [
              {
                id: "submitted-user-turn-with-output",
                role: "user",
                text: "继续排查白屏",
                type: "message",
              },
              {
                id: "assistant-turn-with-output",
                role: "assistant",
                text: "正在检查",
                type: "message",
              },
            ],
            startedAt: "2026-07-24T00:00:00.000Z",
            status: "running",
          },
        ],
      };
      const store = createTaskStore(
        { projectId: snapshot.projectId, taskId: snapshot.id },
        {
          checkpoint: { sequence: 2, sessionId: "runtime-1" },
          snapshot: runningSnapshot,
        },
      );
      const markup = renderToStaticMarkup(
        <TaskTimeline
          projectId={snapshot.projectId}
          runtime={{
            ...unpaginatedRuntime,
            connectionState: "connected",
            error: null,
            isPending: false,
            store,
          }}
          submissionStartedAt="2026-07-24T00:01:00.000Z"
          submissionTurnId="turn-with-output"
          taskId={snapshot.id}
        />,
      );

      expect(markup).toContain("1m 5s");
      expect(markup).not.toContain('dateTime="PT5S"');
      expect(markup.match(/aria-label="AI 回复正在运行"/gu)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the official-style empty chat prompt around the project selector", () => {
    const markup = renderToStaticMarkup(
      <TaskTimeline
        onProjectChange={() => undefined}
        projectId="codexly"
        projects={[
          {
            createdAt: "2026-07-22T06:00:00.000Z",
            id: "codexly",
            name: "Codexly",
            roots: [{ id: "root-codexly", path: "/workspace/Codexly" }],
          },
          {
            createdAt: "2026-07-22T06:30:00.000Z",
            id: "superwork",
            name: "superwork",
            roots: [{ id: "root-superwork", path: "/workspace/superwork" }],
          },
        ]}
      />,
    );

    expect(markup).toContain('<select aria-label="选择新聊天项目"');
    expect(markup).toContain('<option value="temporary">聊天</option>');
    expect(markup).toContain('<option value="codexly" selected="">Codexly</option>');
    expect(markup).toContain("我们应该在");
    expect(markup).toContain("中做些什么？");
    expect(markup).toContain("lucide-message-square-code");
    expect(markup).toContain("lucide-chevron-down");
    expect(markup).toContain("size-12");
    expect(markup).toContain("text-xl");
    expect(markup).toContain("mt-5");
    expect(markup).toContain("flex-wrap");
    expect(markup).toContain("items-center");
    expect(markup).toContain("justify-center");
    expect(markup).toContain("underline-offset-4");
    expect(markup).not.toContain("align-middle");
    expect(markup).not.toContain("选择一个任务查看历史。");
    expect(markup).not.toContain("lucide-folder-git-2");
    expect(markup).not.toContain("lucide-cloud");
    expect(markup).not.toContain("lucide-chevron-right");
    expect(markup).not.toContain("lucide-minus");
    expect(markup).not.toContain("size-20");
    expect(markup).not.toContain("text-3xl");
    expect(markup).not.toContain("text-4xl");
    expect(markup).not.toContain('aria-label="切换新聊天项目，当前 Codexly"');
  });

  it("renders live item content from the normalized store instead of a stale root snapshot", () => {
    const runningSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "running",
      turns: [
        {
          completedAt: null,
          error: null,
          id: "turn-running",
          items: [
            {
              id: "message-running",
              role: "assistant",
              text: "开始并继续",
              type: "message",
            },
          ],
          startedAt: snapshot.updatedAt,
          status: "running",
        },
      ],
    };
    const store = createTaskStore(
      { projectId: snapshot.projectId, taskId: snapshot.id },
      {
        checkpoint: { sequence: 1, sessionId: "runtime-1" },
        snapshot: runningSnapshot,
      },
    );
    const markup = renderToStaticMarkup(
      <TaskTimeline
        projectId={snapshot.projectId}
        runtime={{
          ...unpaginatedRuntime,
          connectionState: "connected",
          error: null,
          isPending: false,
          store,
        }}
        taskId={snapshot.id}
      />,
    );

    expect(markup).toContain("开始并继续");
  });

  it("normalizes the starting snapshot through the bounded task store", () => {
    const startingSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      pendingRequests: Array.from({ length: 21 }, (_, index) => ({
        availableDecisions: ["allow", "deny"] as const,
        createdAt: `2026-07-24T00:01:${String(index).padStart(2, "0")}.000Z`,
        expiresAt: null,
        grantRoot: `/workspace/expired-${String(index + 1)}`,
        itemId: `file-change-${String(index + 1)}`,
        projectId: snapshot.projectId,
        reason: null,
        requestId: `number:expired-${String(index + 1)}`,
        status: "expired" as const,
        taskId: snapshot.id,
        turnId: completedTurn.id,
        type: "file_change_approval" as const,
      })),
    };

    const markup = renderToStaticMarkup(
      <TaskTimeline
        projectId={startingSnapshot.projectId}
        runtime={{
          ...unpaginatedRuntime,
          connectionState: "connecting",
          error: null,
          isPending: true,
          store: undefined,
        }}
        startingSnapshot={startingSnapshot}
        taskId={startingSnapshot.id}
      />,
    );

    expect(markup).not.toContain('data-approval-id="number:expired-1"');
    expect(markup).toContain('data-approval-id="number:expired-21"');
  });

  it("renders the latest Turn sections from the normalized store", () => {
    const longSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: Array.from({ length: 100 }, (_, index) => ({
        ...completedTurn,
        id: `turn-${String(index + 1)}`,
        items: [],
      })),
    };
    const store = createTaskStore(
      { projectId: longSnapshot.projectId, taskId: longSnapshot.id },
      {
        checkpoint: { sequence: 1, sessionId: "runtime-long-history" },
        snapshot: longSnapshot,
      },
    );
    const markup = renderToStaticMarkup(
      <TaskTimeline
        projectId={longSnapshot.projectId}
        runtime={{
          ...unpaginatedRuntime,
          connectionState: "connected",
          error: null,
          isPending: false,
          store,
        }}
        taskId={longSnapshot.id}
      />,
    );

    expect(markup).not.toContain('aria-label="Turn 1"');
    expect(markup).toContain('aria-label="Turn 100"');
  });

  it("renders errors for a failed latest turn in the normalized store", () => {
    const failedSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "failed",
      turns: [
        {
          ...completedTurn,
          error: "执行失败",
          items: [
            {
              changes: [{ diff: "+失败前的修改", kind: "update", path: "/workspace/file.ts" }],
              id: "failed-change",
              status: "completed",
              type: "file_change",
            },
          ],
          status: "failed",
        },
      ],
    };
    const store = createTaskStore(
      { projectId: snapshot.projectId, taskId: snapshot.id },
      {
        checkpoint: { sequence: 1, sessionId: "runtime-1" },
        snapshot: failedSnapshot,
      },
    );

    const markup = renderToStaticMarkup(
      <TaskTimeline
        projectId={snapshot.projectId}
        runtime={{
          ...unpaginatedRuntime,
          connectionState: "connected",
          error: null,
          isPending: false,
          store,
        }}
        taskId={snapshot.id}
      />,
    );

    expect(markup).toContain("执行失败");
  });
});
