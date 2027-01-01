import type { AgentItem } from "@/protocol/index.js";
import { describe, expect, it } from "vitest";

import { groupConsecutiveTimelineOperations, summarizeTimelineOperations } from "@codexly/workbench/views/task-timeline-operation-groups";

function groupItems(items: readonly AgentItem[]) {
  const itemsById = new Map(items.map((item) => [item.id, item] as const));
  return groupConsecutiveTimelineOperations(
    items.map((item) => item.id),
    (itemKey) => itemsById.get(itemKey),
  );
}

const webSearch: AgentItem = {
  id: "search-1",
  name: "web_search",
  status: "completed",
  type: "tool",
};
const command: AgentItem = {
  command: "curl https://api.github.com/repos/example/project",
  cwd: "/workspace",
  id: "command-1",
  outputOmitted: { bytes: 0, lines: 0 },
  status: "completed",
  type: "command",
};
const mcpTool: AgentItem = {
  id: "mcp-1",
  name: "mcp__docs__search",
  status: "completed",
  type: "tool",
};
const fileChange: AgentItem = {
  changes: [
    { diff: "--- /dev/null\n+++ b/src/created.ts\n@@ -0,0 +1,1 @@\n+created\n", kind: "create", path: "src/created.ts", stats: { additions: 1, removals: 0 } },
    { diff: "--- a/src/updated.ts\n+++ b/src/updated.ts\n@@ -1,1 +1,1 @@\n-before\n+after\n", kind: "update", path: "src/updated.ts", stats: { additions: 1, removals: 1 } },
    { diff: "--- a/src/deleted.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-deleted\n", kind: "delete", path: "src/deleted.ts", stats: { additions: 0, removals: 1 } },
  ],
  id: "file-change-1",
  status: "completed",
  type: "file_change",
};

describe("groupConsecutiveTimelineOperations", () => {
  it.each(["查看图片", "等待"])("将%s与前后命令、工具归入同一组，普通活动仍分隔操作", (label) => {
    const image: AgentItem = { id: "image", type: "activity", label, detail: "/tmp/image.png", status: "completed" };
    expect(groupItems([command, image, mcpTool])).toEqual([
      { itemKeys: [command.id, image.id, mcpTool.id], key: command.id, type: "operation_group" },
    ]);
    expect(groupItems([image])).toEqual([{ itemKeys: [image.id], key: image.id, type: "operation_group" }]);
    const activity: AgentItem = { ...image, id: "connection", label: "连接状态" };
    expect(groupItems([command, activity, mcpTool])).toEqual([
      { itemKeys: [command.id], key: command.id, type: "operation_group" },
      { itemKey: activity.id, type: "item" },
      { itemKeys: [mcpTool.id], key: mcpTool.id, type: "operation_group" },
    ]);
  });

  it.each(["查看图片", "等待"].flatMap((label) =>
    (["pending", "running", "completed", "failed", "interrupted", undefined] as const).map((status) => ({ label, status })),
  ))(
    "将$label计为工具并正确汇总状态：$status", ({ label, status }) => {
      expect(summarizeTimelineOperations([
        command,
        { id: "image", type: "activity", label, ...(status === undefined ? {} : { status }) },
      ])).toMatchObject({
        commandCount: 1,
        toolCount: 1,
        isActive: status === "pending" || status === "running",
        failedCount: status === "failed" || status === "interrupted" ? 1 : 0,
      });
    },
  );

  it("groups reasoning with tools and file edits", () => {
    expect(groupItems([
      { id: "reason-1", content: "", summary: "**Inspect** files", type: "reasoning" },
      webSearch,
      fileChange,
    ])).toEqual([{ itemKeys: ["reason-1", "search-1", "file-change-1"], key: "reason-1", type: "operation_group" }]);
  });
  it("groups visually consecutive operations", () => {
    const items: AgentItem[] = [
      webSearch,
      command,
      mcpTool,
      fileChange,
      { id: "assistant-1", role: "assistant", text: "继续分析", type: "message" },
    ];

    expect(groupItems(items)).toEqual([
      {
        itemKeys: ["search-1", "command-1", "mcp-1", "file-change-1"],
        key: "search-1",
        type: "operation_group",
      },
      { itemKey: "assistant-1", type: "item" },
    ]);
  });

  it("groups multiple file changes stored in one item", () => {
    expect(groupItems([fileChange])).toEqual([
      {
        itemKeys: ["file-change-1"],
        key: "file-change-1",
        type: "operation_group",
      },
    ]);
  });
});
