import "@codexly/workbench/i18n";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { TimelineItemContent } from "@codexly/workbench/views/task-timeline-items";
import { formatToolDuration } from "@codexly/workbench/views/task-timeline-status";

describe("tool duration", () => {
  it.each([
    { status: "running", expectedMarkup: expect.stringContaining("正在编辑") },
    { status: "completed", expectedMarkup: "" },
  ] as const)("renders empty file changes with status $status", ({ status, expectedMarkup }) => {
    const markup = renderToStaticMarkup(createElement(TimelineItemContent, {
      isLastTurnItem: true,
      item: { id: "file-1", changes: [], status, type: "file_change" },
      itemTiming: { startedAtMs: 1_000, completedAtMs: 3_500 },
      onOpenFileDiff: () => undefined, onOpenSourceFile: () => undefined,
      projectId: "project-1", taskId: "task-1", turnStatus: status,
    }));
    expect(markup).toEqual(expectedMarkup);
    expect(markup).not.toContain("data-tool-duration");
  });
  it("keeps file buttons without the completed edit summary", () => {
    const markup = renderToStaticMarkup(createElement(TimelineItemContent, {
      isLastTurnItem: true,
      item: {
        id: "file-1",
        changes: [{ kind: "update", path: "src/example.ts", diff: "@@ -1 +1 @@\n-old\n+new", stats: { additions: 1, removals: 1 } }],
        status: "completed",
        type: "file_change",
      },
      itemTiming: { startedAtMs: 1_000, completedAtMs: 3_500 },
      onOpenFileDiff: () => undefined, onOpenSourceFile: () => undefined,
      projectId: "project-1", taskId: "task-1", turnStatus: "running",
    }));
    expect(markup).toContain("example.ts");
    expect(markup).not.toContain("已编辑 1 个文件");
  });
  it("freezes completed duration after later clock ticks", () => {
    expect(formatToolDuration({ startedAtMs: 1_000, completedAtMs: 3_500 }, 10_000)).toBe("2.5s");
  });
  it("renders elapsed duration while a command is running", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T00:00:03.500Z"));
    try {
      const markup = renderToStaticMarkup(
        createElement(TimelineItemContent, {
          isLastTurnItem: true,
          item: {
            command: "pwd",
            cwd: "/workspace",
            id: "command-live",
            outputOmitted: { bytes: 0, lines: 0 },
            status: "running",
            type: "command",
          },
          itemTiming: { startedAtMs: Date.parse("2026-09-26T00:00:01.000Z") },
          onOpenFileDiff: () => undefined,
          onOpenSourceFile: () => undefined,
          projectId: "project-1",
          taskId: "task-1",
          turnStatus: "running",
        }),
      );
      expect(markup).toMatch(/data-slot="trace-title"[^>]*>.*?data-tool-duration[^>]*>2\.5s<\/span>/su);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders duration before the command status without a timestamp", () => {
    const markup = renderToStaticMarkup(
      createElement(TimelineItemContent, {
        isLastTurnItem: true,
        item: {
          command: "pwd",
          cwd: "/workspace",
          id: "command-1",
          outputOmitted: { bytes: 0, lines: 0 },
          status: "completed",
          type: "command",
        },
        itemTiming: { startedAtMs: 1_753_318_800_000, completedAtMs: 1_753_318_802_500 },
        onOpenFileDiff: () => undefined,
        onOpenSourceFile: () => undefined,
        projectId: "project-1",
        taskId: "task-1",
        turnStatus: "completed",
      }),
    );
    expect(markup).toMatch(/data-slot="trace-title"[^>]*>.*?data-tool-duration[^>]*>2\.5s<\/span>/su);
    expect(markup).not.toContain(new Date(1_753_318_800_000).toISOString());
  });

  it("renders generic and subagent tool durations beside their statuses", () => {
    for (const item of [
      { id: "tool-1", name: "read_file", status: "completed", type: "tool" },
      { id: "subagent-1", name: "agent/wait", status: "completed", type: "tool" },
    ] as const) {
      const markup = renderToStaticMarkup(
        createElement(TimelineItemContent, {
          isLastTurnItem: true,
          item,
          itemTiming: { startedAtMs: 1_753_318_800_000, completedAtMs: 1_753_318_800_250 },
          onOpenFileDiff: () => undefined,
          onOpenSourceFile: () => undefined,
          projectId: "project-1",
          taskId: "task-1",
          turnStatus: "completed",
        }),
      );
      expect(markup).toMatch(/data-slot="trace-title"[^>]*>.*?data-tool-duration[^>]*>250ms<\/span>/su);
      expect(markup).not.toContain("dateTime=");
    }
  });
});
