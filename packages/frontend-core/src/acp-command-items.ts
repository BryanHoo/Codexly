import {
  CURATED_ACP_ENGINES,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AgentEngine,
} from "@codexly/protocol";

const codexCommandLabels = new Map<string, readonly [description: string, hint?: string]>([
  ["plan", ["开启计划模式"]],
  ["mcp", ["查看 MCP 服务器状态，或重新连接", "[reconnect]"]],
  ["skills", ["列出可用技能"]],
  ["status", ["查看会话配置和令牌用量"]],
  ["review", ["审查未提交的改动，或按自定义要求审查", "可选：审查要求"]],
  ["review-branch", ["审查相对于指定分支的改动", "基准分支名"]],
  ["review-commit", ["审查指定提交", "提交 SHA"]],
  ["compact", ["压缩会话上下文"]],
  ["goal", ["查看或管理持续目标", "[目标内容 | clear | pause | resume]"]],
  ["logout", ["退出 Codex 账号"]],
]);

type CommandLabel = readonly [
  description: string,
  keyword: string,
  hint?: string,
  englishHint?: string,
];
const antigravityCommandLabels = new Map<string, CommandLabel>([
  ["goal", ["持续执行直到完成目标", "目标", "目标和验收条件", "<objective>"]],
  ["compact", ["压缩对话上下文", "压缩", "保留内容（可选）", "[details to retain]"]],
  ["schedule", ["创建一次性或周期任务", "定时", "时间与任务", "<when> <task>"]],
  ["browser", ["交给浏览器智能体执行", "浏览器", "网页任务", "<task>"]],
  ["plan", ["生成可审查的实施计划", "计划", "任务说明（可选）", "[task]"]],
  ["grill-me", ["通过提问明确需求", "澄清", "讨论主题（可选）", "[topic]"]],
  ["teamwork", ["组织多个智能体协作", "团队", "协作任务", "<task>"]],
  ["learn", ["把经验整理成规则或技能", "学习", "经验或修正（可选）", "[instruction]"]],
  ["boost", ["深入分析复杂任务", "推理", "任务说明", "<task>"]],
  [
    "agy-customizations",
    ["查询技能、规则和插件的配置方式", "配置", "配置需求（可选）", "[request]"],
  ],
  ["antigravity-guide", ["查询 Antigravity 官方用法", "帮助", "问题（可选）", "[question]"]],
]);

const claudeCommandLabels = new Map<string, CommandLabel>([
  ["compact", ["压缩对话上下文", "压缩", "摘要重点（可选）", "[focus]"]],
  ["context", ["查看上下文窗口占用", "上下文"]],
  ["init", ["为项目生成 CLAUDE.md", "初始化"]],
  ["mcp", ["查看或管理 MCP 服务器", "工具"]],
  ["review", ["审查拉取请求", "审查", "PR 编号（可选）", "[PR number]"]],
  ["security-review", ["检查当前分支的改动", "安全审查"]],
]);

const openCodeCommandLabels = new Map<string, CommandLabel>([
  ["compact", ["压缩对话上下文", "压缩"]],
  ["init", ["初始化项目的 AGENTS.md", "初始化"]],
  [
    "review",
    ["审查提交、分支或未提交改动", "审查", "提交、分支或 PR（可选）", "[commit | branch | PR]"],
  ],
]);

const commandLabels = new Map<AgentEngine, ReadonlyMap<string, CommandLabel>>([
  ["claude", claudeCommandLabels],
  ["acp-antigravity-acp", antigravityCommandLabels],
  ["acp-opencode", openCodeCommandLabels],
  [
    "acp-codefree-o",
    new Map([...openCodeCommandLabels, ["usage", ["查看账号的周额度和 5 小时剩余额度", "额度"]]]),
  ],
]);

/** 仅整理菜单。会话公告仍由 Agent 提供，原生命令走普通 ACP prompt。 */
export function createAcpCommandItems(
  commands: readonly AcpAvailableCommand[],
  engine?: AgentEngine,
  configOptions?: readonly AcpConfigOption[],
  language?: string,
) {
  const codex = engine === "codex";
  const labels = engine ? commandLabels.get(engine) : undefined;
  const curated = CURATED_ACP_ENGINES.some((candidate) => candidate === engine);
  const chinese = language === "zh-CN";
  const seen = new Set<string>();
  const hasPlanControl =
    codex &&
    configOptions?.some(
      (option) =>
        option.id === "collaboration_mode" &&
        option.type === "select" &&
        option.options.some((choice) => "value" in choice && choice.value === "plan"),
    );
  return commands
    .filter(({ name }) => {
      const key = name.toLowerCase();
      // 精选 Agent 的任务标题由应用管理。保留同名命令首项的发送名称和顺序。
      if (
        !name ||
        /\s/u.test(name) ||
        seen.has(key) ||
        (curated && key === "rename") ||
        (key === "plan" && hasPlanControl)
      )
        return false;
      seen.add(key);
      return true;
    })
    .map(({ name, description, input }) => {
      // Codex ACP 把 Skill 与命令一起公告，补全时使用 Codex 的 $name 调用语法。
      const skill = codex && name.startsWith("$");
      const label = skill ? name : `/${name}`;
      const translated = codex && chinese ? codexCommandLabels.get(name) : undefined;
      const commandLabel = labels?.get(name.toLowerCase());
      const hint = input?.hint;
      const codexHint = input ? translated?.[1] : undefined;
      const fallbackHint = commandLabel?.[chinese ? 2 : 3];
      // CodeFree O 和 OpenCode 会用模板变量作为参数提示。已知命令用实际参数说明替换变量。
      const useFallback =
        !hint?.trim() ||
        ((engine === "acp-opencode" || engine === "acp-codefree-o") &&
          hint.trim() === "$ARGUMENTS");
      const argumentHint = codexHint ?? (useFallback ? (fallbackHint ?? hint) : hint);
      return {
        action: "native" as const,
        command: name,
        id: `acp:${name}`,
        label,
        ...(skill ? { content: label } : {}),
        description: (chinese ? commandLabel?.[0] : undefined) ?? translated?.[0] ?? description,
        keywords: chinese && commandLabel ? [name, commandLabel[1]] : [name],
        ...(argumentHint === undefined ? {} : { argumentHint }),
      };
    });
}
