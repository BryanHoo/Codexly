import { Tool } from "../../../shared/components/agent/tool.js";
import type { ReactElement, ReactNode } from "react";
import type { AgentItem } from "@codexly/protocol";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeTaskSnapshot } from "../../conversation/runtime/task-runtime.js";
import { TaskSnapshotTimeline } from "./task-timeline.js";
import { TimelineItemContent } from "./task-timeline-items.js";
import { formatToolDuration } from "./task-timeline-status.js";
import { renderToStaticMarkup, completedTurn, snapshot } from "./task-timeline.test-support.js";

describe("task timeline tools", () => {
  it("hides completed edit rows while keeping live editing and file buttons", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T00:00:03.500Z"));
    try {
      const props = {
        isLastTurnItem: true,
        onOpenFileDiff: vi.fn(),
        onOpenSourceFile: vi.fn(),
        projectId: "project-1",
        taskId: "task-1",
        turnStatus: "running" as const,
      };
      const file: Extract<AgentItem, { type: "file_change" }> = {
        id: "file-1",
        changes: [],
        status: "running",
        type: "file_change",
      };
      const running = renderToStaticMarkup(
        <TimelineItemContent
          {...props}
          item={file}
          itemTiming={{ startedAtMs: Date.parse("2026-09-26T00:00:01.000Z") }}
        />,
      );
      expect(running).toContain("正在编辑");
      expect(running).not.toContain("data-tool-duration");
      const change = {
        kind: "update" as const,
        path: "src/example.ts",
        diff: "@@ -1 +1 @@\n-old\n+new",
      };
      const completedWhileRunning = renderToStaticMarkup(
        <TimelineItemContent
          {...props}
          item={{ ...file, changes: [change], status: "completed" }}
          itemTiming={{ startedAtMs: 1_000, completedAtMs: 3_500 }}
        />,
      );
      expect(completedWhileRunning).toContain("example.ts");
      expect(completedWhileRunning).not.toContain("已编辑 1 个文件");
      const completed = renderToStaticMarkup(
        <TimelineItemContent
          {...props}
          item={{ ...file, status: "completed" }}
          turnStatus="completed"
          itemTiming={{ startedAtMs: 1_000, completedAtMs: 3_500 }}
        />,
      );
      expect(completed).toBe("");
      const reasoning = renderToStaticMarkup(
        <TimelineItemContent
          {...props}
          item={{ id: "reasoning-1", content: "", summary: "检查", type: "reasoning" }}
          itemTiming={{ startedAtMs: 1_000, completedAtMs: 3_500 }}
        />,
      );
      expect(reasoning).not.toContain("data-tool-duration");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the final file summary when a completed edit has timing", () => {
    const markup = renderToStaticMarkup(
      <TaskSnapshotTimeline
        snapshot={{
          ...snapshot,
          turns: [
            {
              ...completedTurn,
              itemTimings: { "file-1": { startedAtMs: 1_000, completedAtMs: 3_500 } },
              items: [
                {
                  id: "file-1",
                  status: "completed",
                  type: "file_change",
                  changes: [
                    { kind: "update", path: "src/example.ts", diff: "@@ -1 +1 @@\n-old\n+new" },
                  ],
                },
                {
                  id: "final-1",
                  role: "assistant",
                  phase: "final_answer",
                  text: "完成",
                  type: "message",
                },
              ],
            },
          ],
        }}
      />,
    );
    expect(markup).toContain("已编辑 1 个文件");
    expect(markup.match(/已编辑 1 个文件/gu)).toHaveLength(1);
    expect(markup).not.toContain('data-ai-task="" data-status="completed"');
    expect(markup).toContain("example.ts");
  });
  it("shows elapsed duration while a command is running", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T00:00:03.500Z"));
    try {
      const markup = renderToStaticMarkup(
        <TimelineItemContent
          isLastTurnItem
          item={{
            command: "pwd",
            cwd: "/workspace",
            id: "command-live",
            outputOmitted: { bytes: 0, lines: 0 },
            status: "running",
            type: "command",
          }}
          itemTiming={{ startedAtMs: Date.parse("2026-09-26T00:00:01.000Z") }}
          onOpenFileDiff={vi.fn()}
          onOpenSourceFile={vi.fn()}
          projectId="project-1"
          taskId="task-1"
          turnStatus="running"
        />,
      );
      expect(markup).toMatch(
        /data-slot="trace-title"[^>]*>.*?data-tool-duration[^>]*>2\.5s<\/span>/su,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("freezes a completed tool duration", () => {
    const timing = { startedAtMs: 1_000, completedAtMs: 3_500 };
    expect(formatToolDuration(timing, 10_000)).toBe("2.5s");
  });

  it("defers completed ANSI command output until the tool is opened", () => {
    const ansiOutput = "\u001B[31m失败\u001B[0m\n请检查日志";
    const commandSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              command: "pnpm check",
              cwd: "/workspace/Codexly",
              id: "command-completed",
              output: ansiOutput,
              outputOmitted: { bytes: 128, lines: 3 },
              status: "completed",
              type: "command",
            },
          ],
        },
      ],
    };

    // 折叠时即使 DOM 没有输出，也不能为摘要预先解码和拼接日志正文。
    using decode = vi.spyOn(TextDecoder.prototype, "decode");
    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={commandSnapshot} />);

    expect(decode).not.toHaveReturnedWith(ansiOutput);
    expect(markup).toContain("pnpm check");
    expect(markup).toContain("已完成");
    expect(markup).not.toContain('data-terminal=""');
    expect(markup).not.toContain('aria-label="复制命令输出"');
    expect(markup).not.toContain("请检查日志");
    expect(markup).not.toContain("\u001B[31m");
    expect(markup).not.toContain("命令输出已省略 128 个 UTF-8 字节和 3 行");
  });

  it("renders command input before output when the tool is expanded", () => {
    const commandElement = TimelineItemContent({
      isLastTurnItem: true,
      item: {
        command: "pnpm check",
        cwd: "/workspace/Codexly",
        id: "command-expanded",
        output: "268 passed",
        outputOmitted: { bytes: 128, lines: 3 },
        status: "completed",
        type: "command",
      },
      onOpenFileDiff: vi.fn(),
      onOpenSourceFile: vi.fn(),
      projectId: "codexly",
      taskId: "task-1",
      turnStatus: "completed",
    }) as ReactElement<{ children: ReactNode }>;

    // 在真实折叠上下文中展开，验证延迟挂载内容。
    const markup = renderToStaticMarkup(<Tool defaultOpen>{commandElement.props.children}</Tool>);

    expect(markup).toContain("参数");
    expect(markup).toContain("&quot;command&quot;: &quot;pnpm check&quot;");
    expect(markup).toContain("&quot;cwd&quot;: &quot;/workspace/Codexly&quot;");
    expect(markup).toContain("268 passed");
    expect(markup).toContain("命令输出已省略 128 个 UTF-8 字节和 3 行");
    expect(markup.indexOf("参数")).toBeLessThan(markup.indexOf("268 passed"));
  });

  it("keeps a running command collapsed and shows the generic running status", () => {
    const runningCommandSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "running",
      turns: [
        {
          ...completedTurn,
          completedAt: null,
          items: [
            {
              command: "pnpm test",
              cwd: "/workspace/Codexly",
              id: "command-running",
              outputOmitted: { bytes: 0, lines: 0 },
              status: "running",
              type: "command",
            },
          ],
          status: "running",
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={runningCommandSnapshot} />);

    expect(markup).not.toMatch(/<details[^>]* open/u);
    expect(markup).not.toContain('data-terminal=""');
    expect(markup).not.toContain("/workspace/Codexly");
    expect(markup).toContain('aria-label="AI 回复正在运行"');
    expect(markup).toContain(">正在运行</span>");
  });

  it("keeps completed commands in the timeline while the turn shows a generic running status", () => {
    const runningSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "running",
      turns: [
        {
          ...completedTurn,
          completedAt: null,
          items: [
            {
              command: "sed -n '1,240p' SKILL.md",
              cwd: "/workspace/Codexly",
              id: "command-read-skill",
              outputOmitted: { bytes: 0, lines: 0 },
              status: "completed",
              type: "command",
            },
            {
              content: "",
              id: "reasoning-after-command",
              summary: "",
              type: "reasoning",
            },
          ],
          status: "running",
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={runningSnapshot} />);

    expect(markup).toContain('data-agent-shimmer=""');
    expect(markup).toContain('aria-label="AI 回复正在运行"');
    expect(markup).toContain(">正在运行</span>");
    expect(markup).not.toContain("已运行");
  });

  it("hides transient context compaction after assistant streaming resumes", () => {
    const runningSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "running",
      turns: [
        {
          ...completedTurn,
          completedAt: null,
          items: [
            {
              id: "activity-context-compaction",
              label: "上下文压缩",
              status: "completed",
              transient: true,
              type: "activity",
            },
            {
              id: "message-after-compaction",
              role: "assistant",
              text: "继续处理当前任务。",
              type: "message",
            },
          ],
          status: "running",
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={runningSnapshot} />);

    expect(markup).not.toContain("上下文压缩");
    expect(markup).toContain('aria-label="AI 回复正在运行"');
    expect(markup).not.toContain('aria-label="AI 回复正在运行：上下文压缩"');
  });

  it("shows a generic running status during transient context compaction", () => {
    const runningSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      status: "running",
      turns: [
        {
          ...completedTurn,
          completedAt: null,
          items: [
            {
              id: "activity-context-compaction",
              label: "上下文压缩",
              status: "running",
              transient: true,
              type: "activity",
            },
          ],
          status: "running",
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={runningSnapshot} />);

    expect(markup).toContain('aria-label="AI 回复正在运行"');
    expect(markup).toContain(">正在运行</span>");
  });

  it("does not retain transient context compaction after the turn completes", () => {
    const completedSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              id: "activity-context-compaction",
              label: "上下文已压缩",
              transient: true,
              type: "activity",
            },
            {
              id: "message-after-compaction",
              phase: "final_answer",
              role: "assistant",
              text: "处理完成。",
              type: "message",
            },
          ],
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={completedSnapshot} />);

    expect(markup).toContain("处理完成。");
    expect(markup).not.toContain("上下文已压缩");
  });

  it("defers completed generic tool input and output until the tool is opened", () => {
    const toolSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              id: "tool-read-file",
              input: { path: "src/index.ts" },
              name: "read_file",
              output: { content: "export {};", lines: 1 },
              status: "completed",
              type: "tool",
            },
          ],
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={toolSnapshot} />);

    expect(markup).toContain("read_file");
    expect(markup).toContain("已完成");
    expect(markup).not.toContain(">参数<");
    expect(markup).not.toContain(">结果<");
    expect(markup).not.toContain("&quot;path&quot;: &quot;src/index.ts&quot;");
    expect(markup).not.toContain("&quot;lines&quot;: 1");
  });

  it("maps declined and interrupted agent items to official tool terminal states", () => {
    const toolSnapshot: RuntimeTaskSnapshot = {
      ...snapshot,
      turns: [
        {
          ...completedTurn,
          items: [
            {
              id: "tool-declined",
              name: "request_permission",
              status: "declined",
              type: "tool",
            },
            {
              id: "tool-interrupted",
              name: "background_task",
              output: "连接已中断",
              status: "interrupted",
              type: "tool",
            },
          ],
        },
      ],
    };

    const markup = renderToStaticMarkup(<TaskSnapshotTimeline snapshot={toolSnapshot} />);

    expect(markup).toContain("已拒绝");
    expect(markup).toContain("失败");
    expect(markup).not.toContain('data-operation-group=""');
    expect(markup).not.toMatch(/<details[^>]* open/u);
    expect(markup).not.toContain(">错误<");
    expect(markup).not.toContain("连接已中断");
  });
});
