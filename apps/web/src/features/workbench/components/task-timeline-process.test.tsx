import { describe, expect, it } from "vitest";
import type { AgentItem } from "@codexly/protocol";
import type { RuntimeTaskSnapshot } from "@codexly/client/runtime/task-runtime";
import {
  resolveCompletedTurnProcessItemIds,
  TaskSnapshotTimeline,
} from "@codexly/workbench/views/task-timeline";
import { getUserMessageCopyText } from "@codexly/frontend-core/prompt-content";
import { renderToStaticMarkup, completedTurn, snapshot } from "./task-timeline.test-support.js";

describe("task timeline process", () => {
  it("ACP 未提供 phase 时保留末次答复并折叠之前的工具和说明", () => {
    const items: AgentItem[] = [
      { id: "progress", type: "message", role: "assistant", text: "先检查项目" },
      { id: "tool", type: "tool", name: "读取文件", status: "completed" },
      { id: "reply", type: "message", role: "assistant", text: "检查完成" },
      { id: "acp:tool:late", type: "tool", name: "迟到工具", status: "completed" },
    ];
    expect(resolveCompletedTurnProcessItemIds(items, "completed", false, false, true)).toEqual([
      "progress",
      "tool",
      "acp:tool:late",
    ]);
    expect(resolveCompletedTurnProcessItemIds(items, "running")).toEqual([]);
    const markup = renderToStaticMarkup(
      <TaskSnapshotTimeline
        snapshot={{ ...snapshot, runtime: "acp", turns: [{ ...completedTurn, items }] }}
      />,
    );
    expect(markup).toContain("检查完成");
    expect(markup).not.toContain("先检查项目");
    expect(markup).not.toContain("迟到工具");
    expect(markup).toContain('aria-label="展开执行过程"');
  });
  it.each([undefined, "commentary", "partial_answer", "final_answer"] as const)(
    "folds async questions with phase %s while keeping the final answer visible",
    (phase) => {
      const question = {
        id: "async-question",
        type: "message",
        role: "assistant",
        text: "请确认登录状态",
        questions: [{ title: "请确认登录状态", options: null }],
        ...(phase === undefined ? {} : { phase }),
      } satisfies AgentItem;
      const answer = {
        id: "answer",
        type: "message",
        role: "assistant",
        phase: "final_answer",
        text: "已完成修复",
      } as const;
      const items = [question, answer];
      expect(resolveCompletedTurnProcessItemIds(items, "running")).toEqual([]);
      expect(resolveCompletedTurnProcessItemIds(items, "completed")).toEqual([question.id]);
      // 问题自身也可能标记为 final_answer，且可能是回合最后一条消息。
      expect(resolveCompletedTurnProcessItemIds([answer, question], "completed")).toEqual([
        question.id,
      ]);
      expect(resolveCompletedTurnProcessItemIds([question], "completed")).toEqual([question.id]);
      const markup = renderToStaticMarkup(
        <TaskSnapshotTimeline
          snapshot={{
            ...snapshot,
            turns: [{ ...completedTurn, items }],
          }}
        />,
      );
      expect(markup).not.toContain("请确认登录状态");
      expect(markup).toContain("已完成修复");
      expect(markup).toContain('aria-label="展开执行过程"');
    },
  );
  it("keeps partial answers visible when a later final answer completes the turn", () => {
    const items = [
      {
        id: "partial",
        type: "message",
        role: "assistant",
        phase: "partial_answer",
        text: "第一部分",
      },
      { id: "progress", type: "message", role: "assistant", phase: "commentary", text: "继续检查" },
      { id: "final", type: "message", role: "assistant", phase: "final_answer", text: "检查完成" },
    ] as const;
    expect(resolveCompletedTurnProcessItemIds(items, "running")).toEqual([]);
    expect(resolveCompletedTurnProcessItemIds(items, "completed")).toEqual(["progress"]);
  });
  it("renders the latest turns and omits earlier history on the first render", () => {
    const longSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: Array.from({ length: 51 }, (_, index) => ({
        ...completedTurn,
        id: `turn-${String(index + 1)}`,
        items: [],
      })),
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={longSnapshot} />);

    expect(markup.match(/data-slot="message-scroller-item"/g)?.length).toBeLessThan(10);
    expect(markup).toContain('aria-label="Turn 51"');
    expect(markup).not.toContain('aria-label="Turn 1"');
  });

  it("在部分回复后先说明恢复方式，再显示智能体返回的原因", () => {
    const failedSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "failed",
      turns: [
        {
          ...completedTurn,
          error: "上游服务暂时不可用",
          items: [
            {
              id: "message-assistant-partial",
              role: "assistant",
              text: "已经完成部分分析。",
              type: "message",
            },
          ],
          status: "failed",
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={failedSnapshot} />);

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("服务暂时不可用，请稍后重试。");
    expect(markup).toContain("上游服务暂时不可用");
    expect(markup).not.toContain("Turn 执行失败");
    expect(markup.indexOf("已经完成部分分析。")).toBeLessThan(markup.indexOf("请稍后重试"));
    expect(markup.indexOf("请稍后重试")).toBeLessThan(markup.indexOf("上游服务暂时不可用"));
  });

  it("renders skills carried by historical user messages", () => {
    const skillMessageSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              id: "message-user-skill",
              role: "user",
              skills: [{ name: "review-security" }, { name: "documentation-writer" }],
              text: "检查认证边界。",
              type: "message",
            },
          ],
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={skillMessageSnapshot} />);

    expect(markup).toContain('data-message-skill="review-security"');
    expect(markup).toContain('data-message-skill="documentation-writer"');
    expect(markup).toContain('data-skill-token=""');
    expect(markup).toContain("$review-security");
    expect(markup).toContain("$documentation-writer");
    expect(markup.indexOf("$review-security")).toBeLessThan(
      markup.indexOf("$documentation-writer"),
    );
    expect(markup).toContain("检查认证边界。");
    expect(markup).not.toContain("SKILL.md");
  });

  it.each(["$review-security 开始检查", "请 $review-security, 继续"])(
    "展示和复制已内联技能的用户消息仅保留一次引用 %s",
    (text) => {
      const item = {
        id: "skill-text",
        type: "message" as const,
        role: "user" as const,
        text,
        skills: [{ name: "review-security" }],
      };
      const markup = renderToStaticMarkup(
        <TaskSnapshotTimeline
          snapshot={{ ...snapshot, turns: [{ ...completedTurn, items: [item] }] }}
        />,
      );
      expect(markup.match(/\$review-security/gu)).toHaveLength(1);
      expect(getUserMessageCopyText(item)).toBe(text);
    },
  );

  it("preserves the text and skill references in a user message with attachments", () => {
    const message: AgentItem = {
      attachments: [
        {
          id: "history/image-1",
          kind: "image",
          mediaType: "image/png",
          name: "diagram.png",
          size: 68,
        },
        {
          id: "history/file-1",
          kind: "file",
          mediaType: "application/pdf",
          name: "requirements.pdf",
          size: 128,
        },
      ],
      id: "message-user-copy",
      role: "user",
      skills: [{ name: "review-security" }],
      text: "检查附件描述。",
      type: "message",
    };

    expect(getUserMessageCopyText(message)).toBe("$review-security\n检查附件描述。");
  });

  it("renders reasoning summaries without exposing raw reasoning content", () => {
    const multiItemResponseSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              id: "message-assistant-progress",
              role: "assistant",
              text: "我先检查消息判定。",
              type: "message",
            },
            {
              content: "正在核对时间线的分组逻辑。",
              id: "reasoning-between-messages",
              summary: "**核对消息分组**",
              type: "reasoning",
            },
            {
              id: "message-assistant-final",
              role: "assistant",
              text: "已修正消息判定。",
              type: "message",
            },
          ],
        },
      ],
    };

    const markup = renderToStaticMarkup(
      <TaskSnapshotTimeline snapshot={multiItemResponseSnapshot} />,
    );

    // 只展示 Codex 提供的摘要，不把原始 reasoning content 传入 DOM。
    expect(markup.match(/data-role="assistant"/g)).toHaveLength(1);
    expect(markup.match(/aria-label="复制消息"/g)).toHaveLength(1);
    expect(markup).not.toContain('dateTime="2026-07-24T00:01:00.000Z"');
    expect(markup).toContain("我先检查消息判定。");
    expect(markup).toContain("已修正消息判定。");
    expect(markup).toContain("核对消息分组");
    expect(markup).not.toContain("正在核对时间线的分组逻辑。");
    expect(markup).toContain('data-reasoning-summary=""');
  });

  it("collapses completed commentary and operations behind the processing time", () => {
    const completedProcessSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              id: "message-assistant-commentary",
              phase: "commentary",
              role: "assistant",
              text: "正在读取项目配置。",
              type: "message",
            },
            {
              command: "pnpm check",
              cwd: "/workspace",
              exitCode: 0,
              id: "command-check",
              output: "检查过程输出",
              outputOmitted: { bytes: 0, lines: 0 },
              status: "completed",
              type: "command",
            },
            {
              id: "message-assistant-final",
              phase: "final_answer",
              role: "assistant",
              text: "检查完成。",
              type: "message",
            },
          ],
        },
      ],
    };

    const markup = renderToStaticMarkup(
      <TaskSnapshotTimeline snapshot={completedProcessSnapshot} />,
    );

    expect(markup).not.toContain("正在读取项目配置。");
    expect(markup).not.toContain("检查过程输出");
    expect(markup).toContain("检查完成。");
    expect(markup).toContain('data-turn-processing-time=""');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('aria-label="展开执行过程"');
  });

  it("only classifies documented commentary and pre-final operations as process items", () => {
    const items: RuntimeTaskSnapshot["turns"][number]["items"] = [
      {
        id: "legacy-assistant-message",
        role: "assistant",
        text: "旧版可见消息。",
        type: "message",
      },
      {
        id: "commentary-message",
        phase: "commentary",
        role: "assistant",
        text: "中间过程。",
        type: "message",
      },
      {
        id: "process-activity",
        label: "读取文件",
        type: "activity",
      },
      {
        id: "process-tool",
        name: "read_file",
        status: "completed",
        type: "tool",
      },
      {
        command: "pnpm check",
        cwd: "/workspace",
        id: "process-command",
        outputOmitted: { bytes: 0, lines: 0 },
        status: "completed",
        type: "command",
      },
      {
        id: "final-message",
        phase: "final_answer",
        role: "assistant",
        text: "最终结果。",
        type: "message",
      },
      {
        id: "post-final-activity",
        label: "最终回复之后的事件",
        type: "activity",
      },
    ];

    expect(resolveCompletedTurnProcessItemIds(items, "completed")).toEqual([
      "commentary-message",
      "process-activity",
      "process-tool",
      "process-command",
    ]);
    expect(resolveCompletedTurnProcessItemIds(items, "running")).toEqual([]);
  });

  it("does not render assistant actions while its turn is still running", () => {
    const runningSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "running",
      turns: [
        {
          ...completedTurn,
          completedAt: null,
          items: [
            {
              id: "message-assistant-progress",
              role: "assistant",
              text: "正在处理。",
              type: "message",
            },
            {
              content: "",
              id: "reasoning-active",
              summary: "**继续思考**",
              type: "reasoning",
            },
          ],
          status: "running",
        },
      ],
    };

    const markup = renderToStaticMarkup(
      <TaskSnapshotTimeline onForkTask={() => Promise.resolve()} snapshot={runningSnapshot} />,
    );

    expect(markup).toContain("正在处理。");
    expect(markup).not.toContain('aria-label="复制消息"');
    expect(markup).not.toContain('aria-label="复制任务"');
    expect(markup).toContain('data-turn-processing-time=""');
    expect(markup).toContain('data-agent-shimmer=""');
    expect(markup).toContain("正在运行");
    expect(markup.indexOf("正在处理。")).toBeLessThan(markup.indexOf("正在运行"));
  });

  it("shows the user message before the 项目 Agent 组件 running shimmer", () => {
    const waitingForAssistantSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "running",
      turns: [
        {
          ...completedTurn,
          completedAt: null,
          items: [
            {
              id: "message-user-waiting",
              role: "user",
              text: "你好",
              type: "message",
            },
          ],
          status: "running",
        },
      ],
    };

    const markup = renderToStaticMarkup(
      <TaskSnapshotTimeline snapshot={waitingForAssistantSnapshot} />,
    );

    expect(markup).toContain('data-agent-shimmer=""');
    expect(markup).toContain("正在运行");
    expect(markup.indexOf("你好")).toBeLessThan(markup.indexOf("正在运行"));
  });

  it("shows completed reasoning summaries without exposing raw content", () => {
    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={snapshot} />);

    expect(markup).toContain('data-reasoning-summary=""');
    expect(markup).toContain("Preparing final build and test verification");
    expect(markup).toContain("Preparing implementation");
  });

  it("renders completed operations individually when no final process fold exists", () => {
    const continuousReasoningSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              content: "",
              id: "reasoning-prepare",
              summary: "**准备检查项目**",
              type: "reasoning",
            },
            {
              id: "tool-read-project",
              input: { path: "package.json" },
              name: "read_file",
              output: "Codexly",
              status: "completed",
              type: "tool",
            },
            {
              command: "pnpm check",
              cwd: "/workspace/Codexly",
              id: "command-check-project",
              output: "268 passed",
              outputOmitted: { bytes: 0, lines: 0 },
              status: "completed",
              type: "command",
            },
            {
              content: "",
              id: "reasoning-finish",
              summary: "**整理项目结论**",
              type: "reasoning",
            },
          ],
        },
      ],
    };

    const markup = renderToStaticMarkup(
      <TaskSnapshotTimeline snapshot={continuousReasoningSnapshot} />,
    );

    expect(markup).toContain("准备检查项目");
    expect(markup).toContain("整理项目结论");
    expect(markup).not.toContain('data-operation-group=""');
    expect(markup).toContain("read_file");
    expect(markup).toContain("pnpm check");
    expect(markup.indexOf("read_file")).toBeLessThan(markup.indexOf("pnpm check"));
  });

  it("does not render an empty reasoning placeholder", () => {
    const emptyReasoningSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [{ content: "", id: "reasoning-empty", summary: "", type: "reasoning" }],
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={emptyReasoningSnapshot} />);

    expect(markup).not.toContain('data-ai-chain-of-thought=""');
    expect(markup).not.toContain('data-reasoning-summary=""');
    expect(markup).not.toContain(">推理<");
  });
});
