import { expect, it } from "vitest";
import { getToolTitle, getEmbeddedSubagentReference } from "./tool-presentation.js";

it("formats tool path titles while preserving commands and input", () => {
  const input = { file_path: String.raw`\\?\C:\repo\file.ts` };
  const item = {
    id: "tool",
    type: "tool" as const,
    status: "running" as const,
    name: "Read",
    input,
  };
  expect(getToolTitle(item)).toBe(String.raw`Read · C:\repo\file.ts`);
  expect(input.file_path).toBe(String.raw`\\?\C:\repo\file.ts`);
  expect(
    getToolTitle({
      ...item,
      name: "Grep",
      input: { pattern: "TODO", path: String.raw`\\?\UNC\server\share` },
    }),
  ).toBe(String.raw`Grep · TODO · \\server\share`);
  expect(
    getToolTitle({
      ...item,
      name: "Bash",
      input: { command: String.raw`type \\?\C:\repo\file.ts` },
    }),
  ).toBe(String.raw`Bash · type \\?\C:\repo\file.ts`);
});

it("shows an operation's description or concrete target while retaining the tool identity", () => {
  const tool = (name: string, input: unknown) => ({
    id: "tool",
    name,
    input,
    status: "running" as const,
    type: "tool" as const,
  });
  expect(getToolTitle(tool("Read", { file_path: "/project/组件.tsx" }))).toBe(
    "Read · /project/组件.tsx",
  );
  expect(getToolTitle(tool("Bash", { command: "pnpm test", description: "验证共享组件" }))).toBe(
    "Bash · 验证共享组件",
  );
  expect(getToolTitle(tool("Grep", { pattern: "TODO", path: "src" }))).toBe("Grep · TODO · src");
  expect(getToolTitle(tool("mcp__search__query", { query: "SDK streaming" }))).toBe(
    "mcp__search__query · SDK streaming",
  );
  expect(getToolTitle(tool("Unknown", {}))).toBe("Unknown");
  expect(getToolTitle(tool("Read", { file_path: "x".repeat(2000) })).length).toBeLessThanOrEqual(
    250,
  );
});

it("显示 Antigravity 命令摘要，避免长命令把操作目的挤出标题", () => {
  const command = "pnpm exec prettier " + "packages/ui/src/agent/component.tsx ".repeat(12);
  expect(
    getToolTitle({
      id: "acp:tool:call_1",
      name: command.trim(),
      type: "tool",
      status: "completed",
      input: { CommandLine: command.trim(), toolSummary: "验证共享组件" },
    }),
  ).toBe("验证共享组件");
});

it("CodeFree O 已将路径或命令作为标题时避免重复", () => {
  const tool = { id: "acp:tool:call", type: "tool", status: "completed" } as const;
  expect(getToolTitle({ ...tool, name: "pnpm test", input: { command: "pnpm test" } })).toBe(
    "pnpm test",
  );
  expect(
    getToolTitle({ ...tool, name: "src/app.ts", input: { filePath: "/workspace/src/app.ts" } }),
  ).toBe("src/app.ts");
  expect(
    getToolTitle({ ...tool, name: "Read", input: { filePath: "/workspace/src/app.ts" } }),
  ).toBe("Read · /workspace/src/app.ts");
});

it("marks embedded Claude output as part of the parent rather than a standalone task", () => {
  expect(
    getEmbeddedSubagentReference({
      id: "spawn",
      type: "tool",
      name: "agent/spawn",
      status: "running",
      output: { parentTaskId: "parent", turn: { items: [] } },
    }),
  ).toEqual({ parentTaskId: "parent", itemId: "spawn" });
  expect(
    getEmbeddedSubagentReference({
      id: "spawn",
      type: "tool",
      name: "agent/spawn",
      status: "running",
      output: { agents: [] },
    }),
  ).toBeUndefined();
});
