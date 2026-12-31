import type {
  AcpAvailableCommand,
  AcpConfigOption,
  AgentEngine,
  AgentCommand,
  AgentCapabilities,
  AgentSkill,
} from "@codexly/protocol";
import { createAcpCommandItems } from "@codexly/frontend-core/acp-command-items";

import { getCurrentLanguage, i18n } from "../../../i18n/i18n.js";

import type { PromptCommandAction } from "@codexly/workbench/workbench-composer-contracts";
export type { PromptCommandAction } from "@codexly/workbench/workbench-composer-contracts";
export type PromptCommandItem = Readonly<{
  action: PromptCommandAction;
  command?: string;
  content?: string;
  argumentHint?: string;
  description: string;
  id: string;
  keywords: readonly string[];
  label: string;
}>;

export function getPromptCommandItems({
  projectToolsEnabled = true,
  engineCommands,
  acp,
}: Readonly<{
  projectToolsEnabled?: boolean;
  engineCommands?: readonly AgentCommand[] | undefined;
  acp?:
    | Readonly<{
        availableCommands?: readonly AcpAvailableCommand[];
        engine?: AgentEngine;
        configOptions?: readonly AcpConfigOption[];
      }>
    | undefined;
}> = {}): readonly PromptCommandItem[] {
  const translate = (key: string) => i18n.t(key, { ns: "workbench" });
  const initialize: PromptCommandItem = {
    action: "initialize",
    description: translate("promptCommand.initialize.description"),
    id: "initialize",
    keywords: ["init", "initialize", "初始化", "AGENTS.md"],
    label: translate("promptCommand.initialize.label"),
  };
  if (acp) {
    const acpCommands = acp.availableCommands ?? [];
    const commands = createAcpCommandItems(
      acpCommands,
      acp.engine,
      acp.configOptions,
      getCurrentLanguage(),
    );
    // 项目初始化复用应用已有入口；会话公布同名命令时，交给 Agent 原生执行。
    return projectToolsEnabled &&
      !acpCommands.some(({ name }) => ["init", "initialize"].includes(name.toLowerCase()))
      ? [...commands, initialize]
      : commands;
  }
  const items: readonly PromptCommandItem[] = [
    {
      action: "review",
      description: translate("promptCommand.review.description"),
      id: "review-code",
      keywords: ["review", "code review", "审查", "代码审查"],
      label: translate("promptCommand.review.label"),
    },
    initialize,
    {
      action: "compact",
      description: translate("promptCommand.compact.description"),
      id: "compact",
      keywords: ["compact", "context", "压缩", "上下文"],
      label: translate("promptCommand.compact.label"),
    },
    {
      action: "fork",
      description: translate("promptCommand.fork.description"),
      id: "copy-task",
      keywords: ["fork", "copy", "复制", "任务"],
      label: translate("promptCommand.fork.label"),
    },
    {
      action: "plan",
      description: translate("promptCommand.plan.description"),
      id: "plan",
      keywords: ["plan", "planning", "计划", "规划"],
      label: translate("promptCommand.plan.label"),
    },
    {
      action: "goal",
      description: translate("promptCommand.goal.description"),
      id: "goal",
      keywords: ["goal", "objective", "目标", "长期任务"],
      label: translate("promptCommand.goal.label"),
    },
  ];
  if (engineCommands !== undefined) {
    // 分叉和压缩走应用入口以保持身份、幂等与会话设置；其余命令仍由 SDK 原生执行。
    return [
      ...items.filter((item) => item.action === "fork" || item.action === "compact"),
      ...engineCommands
        .filter((command) => !["fork", "compact"].includes(command.name))
        .map((command) => ({
          action: "native" as const,
          command: command.name,
          id: `native:${command.name}`,
          label: `/${command.name}`,
          description: command.description,
          keywords: [command.name],
        })),
    ];
  }
  return projectToolsEnabled
    ? items
    : items.filter((item) => item.action !== "review" && item.action !== "initialize");
}

export function getPromptCommandAvailability(
  item: PromptCommandItem,
  capabilities: AgentCapabilities | undefined,
  hasTask: boolean,
): Readonly<{ available: boolean; reason?: string }> {
  if (item.action === "saved-prompt") return { available: true };
  if (item.action === "native") return { available: capabilities?.turns.start === true };
  if (capabilities === undefined) {
    return {
      available: false,
      reason: i18n.t("promptCommand.availability.notReady", { ns: "workbench" }),
    };
  }
  if (
    item.action !== "initialize" &&
    item.action !== "goal" &&
    item.action !== "plan" &&
    item.action !== "review" &&
    !hasTask
  ) {
    return {
      available: false,
      reason: i18n.t("promptCommand.availability.noTask", { ns: "workbench" }),
    };
  }

  const available =
    item.action === "initialize"
      ? capabilities.turns.start && (hasTask || capabilities.tasks.start)
      : item.action === "review"
        ? capabilities.turns.review && (hasTask || capabilities.tasks.start)
        : item.action === "compact"
          ? capabilities.turns.compact
          : item.action === "goal"
            ? capabilities.goals.update && capabilities.turns.start
            : item.action === "plan"
              ? capabilities.turns.start
              : capabilities.tasks.fork;
  return available
    ? { available: true }
    : {
        available: false,
        reason: i18n.t("promptCommand.availability.unsupported", { ns: "workbench" }),
      };
}

export type PromptSlashCommand = Readonly<{
  end: number;
  query: string;
  start: number;
}>;

export type PromptFileMention = PromptSlashCommand;

function resolvePromptTrigger(
  draft: string,
  cursorPosition: number,
  trigger: "/" | "@",
): PromptSlashCommand | null {
  if (cursorPosition < 0 || cursorPosition > draft.length) {
    return null;
  }

  const draftBeforeCursor = draft.slice(0, cursorPosition);
  const commandStart = draftBeforeCursor.lastIndexOf(trigger);
  if (commandStart < 0) {
    return null;
  }

  const precedingCharacter = draftBeforeCursor[commandStart - 1];
  const query = draftBeforeCursor.slice(commandStart + 1);
  if ((precedingCharacter !== undefined && !/\s/u.test(precedingCharacter)) || /\s/u.test(query)) {
    return null;
  }

  return { end: cursorPosition, query, start: commandStart };
}

export function resolvePromptSlashCommand(
  draft: string,
  cursorPosition: number,
): PromptSlashCommand | null {
  return resolvePromptTrigger(draft, cursorPosition, "/");
}

export function resolvePromptFileMention(
  draft: string,
  cursorPosition: number,
): PromptFileMention | null {
  return resolvePromptTrigger(draft, cursorPosition, "@");
}

export function filterPromptCommandItems<TItem extends PromptCommandItem>(
  items: readonly TItem[],
  query: string,
): readonly TItem[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (normalizedQuery === "") {
    return items;
  }

  return items.filter((item) =>
    [item.label, ...item.keywords].some((candidate) =>
      candidate.toLocaleLowerCase().includes(normalizedQuery),
    ),
  );
}

export function filterPromptSkills<TSkill extends AgentSkill>(
  skills: readonly TSkill[],
  query: string,
): readonly TSkill[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (normalizedQuery === "") {
    return skills;
  }

  return skills.filter((skill) =>
    [skill.displayName, skill.name, skill.description].some((candidate) =>
      candidate.toLocaleLowerCase().includes(normalizedQuery),
    ),
  );
}

export function movePromptCommandSelection(
  currentIndex: number,
  direction: -1 | 1,
  itemCount: number,
): number {
  if (itemCount === 0) {
    return 0;
  }
  return (currentIndex + direction + itemCount) % itemCount;
}
