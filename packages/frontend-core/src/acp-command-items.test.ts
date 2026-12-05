import { expect, it } from "vitest";
import { createAcpCommandItems } from "./acp-command-items.js";

const engine = "acp-antigravity-acp";

it("Antigravity 只显示已公告命令，保留首项、原始参数和自定义技能", () => {
  const commands = [
    { name: "plan", description: "Plan a task" },
    { name: "PLAN", description: "Duplicate", input: { hint: "duplicate" } },
    { name: "compact", description: "Compact", input: { hint: "focus" } },
    { name: "rename", description: "Rename session" },
    { name: "my-skill", description: "Workspace skill", input: { hint: "scope" } },
  ];
  const items = createAcpCommandItems(commands, engine, [], "zh-CN");
  expect(items.map(({ command }) => command)).toEqual(["plan", "compact", "my-skill"]);
  expect(items).toMatchObject([
    {
      action: "native",
      label: "/plan",
      description: "生成可审查的实施计划",
      argumentHint: "任务说明（可选）",
      keywords: ["plan", "计划"],
    },
    { action: "native", label: "/compact", description: "压缩对话上下文", argumentHint: "focus" },
    { action: "native", label: "/my-skill", description: "Workspace skill", argumentHint: "scope" },
  ]);
  expect(createAcpCommandItems(commands.slice(0, 1), engine, [], "en")).toMatchObject([
    { description: "Plan a task", argumentHint: "[task]" },
  ]);
  expect(createAcpCommandItems([], engine, [], "zh-CN")).toEqual([]);
});

it.each([
  ["claude", "审查拉取请求", "PR 编号（可选）", undefined],
  ["acp-codefree-o", "审查提交、分支或未提交改动", "提交、分支或 PR（可选）", "$ARGUMENTS"],
  ["acp-opencode", "审查提交、分支或未提交改动", "提交、分支或 PR（可选）", "$ARGUMENTS"],
] as const)(
  "按 %s 的命令语义补齐提示，保留会话命令及扩展",
  (engine, description, argumentHint, hint) => {
    expect(
      createAcpCommandItems(
        [
          { name: "review", description: "Review changes", ...(hint ? { input: { hint } } : {}) },
          { name: "rename", description: "Rename session" },
          { name: "mcp:team_check", description: "Custom check", input: { hint: "scope" } },
        ],
        engine,
        [],
        "zh-CN",
      ),
    ).toMatchObject([
      { command: "review", description, argumentHint, keywords: ["review", "审查"] },
      { command: "mcp:team_check", description: "Custom check", argumentHint: "scope" },
    ]);
  },
);

it("第三方 ACP 去重后保留首项、原始名称和自定义文案", () => {
  expect(
    createAcpCommandItems(
      [
        { name: "Check", description: "First", input: { hint: "path" } },
        { name: "check", description: "Duplicate" },
        { name: "invalid name", description: "Invalid" },
        { name: "rename", description: "Custom rename" },
      ],
      "acp-custom",
      [],
      "zh-CN",
    ),
  ).toMatchObject([
    { label: "/Check", command: "Check", description: "First", argumentHint: "path" },
    { label: "/rename", description: "Custom rename" },
  ]);
});
