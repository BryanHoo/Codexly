import type { AcpAvailableCommand, AcpConfigOption, AgentEngine } from "@codexly/protocol";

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

/** 仅整理菜单。会话公告仍由 Agent 提供，原生命令走普通 ACP prompt。 */
export function createAcpCommandItems(
  commands: readonly AcpAvailableCommand[],
  engine?: AgentEngine,
  configOptions?: readonly AcpConfigOption[],
  language?: string,
) {
  const codex = engine === "codex";
  const hasPlanControl =
    codex &&
    configOptions?.some(
      (option) =>
        option.id === "collaboration_mode" &&
        option.type === "select" &&
        option.options.some((choice) => "value" in choice && choice.value === "plan"),
    );
  return (
    commands
      // 本地任务标题由应用管理。只有当前会话提供计划选项时才隐藏重复的模式入口。
      .filter(({ name }) => !codex || (name !== "rename" && !(name === "plan" && hasPlanControl)))
      .map(({ name, description, input }) => {
        // Codex ACP 把 Skill 与命令一起公告，补全时使用 Codex 的 $name 调用语法。
        const skill = codex && name.startsWith("$");
        const label = skill ? name : `/${name}`;
        const translated = codex && language === "zh-CN" ? codexCommandLabels.get(name) : undefined;
        return {
          action: "native" as const,
          command: name,
          id: `acp:${name}`,
          label,
          ...(skill ? { content: label } : {}),
          description: translated?.[0] ?? description,
          keywords: [name],
          ...(input ? { argumentHint: translated?.[1] ?? input.hint } : {}),
        };
      })
  );
}
