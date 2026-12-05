import { expect, it } from "vitest";
import {
  getAcpTaskSubagentOperation,
  getEmbeddedSubagentReference,
  getToolTitle,
} from "./tool-presentation.js";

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

it("识别 Antigravity 子代理委派并保留父任务引用", () => {
  const tool = { id: "acp:tool:call_1", status: "running" as const };
  expect(
    getAcpTaskSubagentOperation(
      {
        ...tool,
        name: "Run invoke_subagent",
        input: { Role: "构建研究员", TypeName: "research", Prompt: "检查缓存依赖。" },
      },
      "parent",
    ),
  ).toEqual({
    name: "agent/spawn",
    prompt: "检查缓存依赖。",
    agents: [
      {
        taskId: tool.id,
        nickname: "构建研究员",
        status: "running",
        embedded: { parentTaskId: "parent", itemId: tool.id },
      },
    ],
  });
  expect(
    getAcpTaskSubagentOperation(
      { ...tool, name: "Running invoke_subagent", input: {}, status: "failed" },
      "parent",
    )?.agents[0],
  ).toMatchObject({ nickname: "Running invoke_subagent", status: "failed" });
  expect(
    getAcpTaskSubagentOperation(
      {
        ...tool,
        name: "Run start_subagent?",
        input: {
          Subagents: [
            { Role: "构建研究员", Prompt: "检查缓存依赖。" },
            { Role: "测试研究员", Prompt: "检查测试依赖。" },
          ],
        },
      },
      "parent",
    ),
  ).toMatchObject({
    prompt: "构建研究员\n检查缓存依赖。\n\n测试研究员\n检查测试依赖。",
    agents: [{ nickname: "构建研究员、测试研究员" }],
  });
  expect(
    getAcpTaskSubagentOperation(
      { ...tool, name: "Run manage_subagents", input: { Action: "list" } },
      "parent",
    ),
  ).toBeNull();
});

it("识别 OpenCode 2.x 的 subagent 工具并忽略同参数的普通工具", () => {
  const tool = {
    id: "acp:tool:call_1",
    status: "running" as const,
    input: { agent: "explore", description: "构建缓存研究", prompt: "查找缓存键定义。" },
  };
  expect(getAcpTaskSubagentOperation({ ...tool, name: "subagent" }, "parent")).toMatchObject({
    prompt: tool.input.prompt,
    agents: [
      {
        taskId: tool.id,
        nickname: tool.input.description,
        status: "running",
        embedded: { parentTaskId: "parent", itemId: tool.id },
      },
    ],
  });
  expect(getAcpTaskSubagentOperation({ ...tool, name: "read" }, "parent")).toBeNull();
});
