import {
  getAcpTaskSubagentOperation,
  type EmbeddedSubagentReference,
} from "./tool-presentation.js";
import type { AgentItem, AgentItemStatus } from "@codexly/protocol";

export type SubagentOperationName = keyof typeof operationTitleKeys;

export type SubagentOperation = Readonly<{
  agents: readonly SubagentOperationAgent[];
  model?: string;
  name: SubagentOperationName;
  prompt?: string;
  reasoningEffort?: string;
}>;

export type SubagentOperationAgent = Readonly<{
  embedded?: EmbeddedSubagentReference;
  message?: string;
  nickname?: string;
  status: AgentItemStatus;
  taskId: string;
}>;

export const operationTitleKeys = {
  "agent/close": "subagent.operationTitles.close",
  "agent/followup_task": "subagent.operationTitles.followupTask",
  "agent/interrupt": "subagent.operationTitles.interrupt",
  "agent/list": "subagent.operationTitles.list",
  "agent/resume": "subagent.operationTitles.resume",
  "agent/send_input": "subagent.operationTitles.sendInput",
  "agent/send_message": "subagent.operationTitles.sendMessage",
  "agent/spawn": "subagent.operationTitles.spawn",
  "agent/wait": "subagent.operationTitles.wait",
} as const;

function isStructuredRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// agy acp 1.6.4 的列表轮询只携带 Action。保留有目标、进度、结果或异常的管理操作。
export function isEmptyAntigravityList(item: Extract<AgentItem, { type: "tool" }>) {
  return (
    item.name === "Run manage_subagents" &&
    item.id.startsWith("acp:tool:") &&
    (item.status === "running" || item.status === "completed") &&
    item.output === undefined &&
    !item.outputAttachments?.length &&
    !item.liveOutputId &&
    !item.progress &&
    isStructuredRecord(item.input) &&
    item.input["Action"] === "list" &&
    Object.keys(item.input).length === 1
  );
}

// 旧版 Codex ACP 的等待工具没有 agent/wait 的结构化结果。只折叠无输出、无目标的
// 协调记录，失败或携带实际结果时仍保留原始工具供排查。
export function codexWaitSender(item: Extract<AgentItem, { type: "tool" }>) {
  const { input } = item;
  if (
    (item.name !== "wait" && item.name !== "Wait for agent activity") ||
    !item.id.startsWith("acp:tool:") ||
    (item.status !== "running" && item.status !== "completed") ||
    item.output !== undefined ||
    item.outputAttachments?.length ||
    !isStructuredRecord(input)
  )
    return;
  const { senderThreadId, receiverThreadIds, agentsStates, prompt } = input;
  if (
    typeof senderThreadId === "string" &&
    prompt == null &&
    Array.isArray(receiverThreadIds) &&
    !receiverThreadIds.length &&
    isStructuredRecord(agentsStates) &&
    !Object.keys(agentsStates).length
  )
    return senderThreadId;
}

function isAgentItemStatus(value: unknown): value is AgentItemStatus {
  return (
    value === "pending" ||
    value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "declined" ||
    value === "interrupted"
  );
}

export function parseSubagentOperation(
  item: Extract<AgentItem, { type: "tool" }>,
  parentTaskId?: string,
): SubagentOperation | null {
  if (!Object.hasOwn(operationTitleKeys, item.name)) {
    return parentTaskId === undefined ? null : getAcpTaskSubagentOperation(item, parentTaskId);
  }
  const input = isStructuredRecord(item.input) ? item.input : {};
  const output = isStructuredRecord(item.output) ? item.output : {};
  const nativeAgents = Array.isArray(output["agents"]) ? output["agents"] : [];
  const agents = nativeAgents.flatMap((value) => {
    if (!isStructuredRecord(value)) {
      return [];
    }
    const taskId = value["taskId"];
    const status = value["status"];
    if (
      typeof taskId !== "string" ||
      !taskId ||
      taskId === parentTaskId ||
      !isAgentItemStatus(status)
    ) {
      return [];
    }
    const message = value["message"];
    const nickname = value["nickname"];
    return [
      {
        ...(typeof message === "string" ? { message } : {}),
        ...(typeof nickname === "string" ? { nickname } : {}),
        status,
        taskId,
      },
    ];
  });
  return {
    agents,
    ...(typeof input["model"] === "string" ? { model: input["model"] } : {}),
    name: item.name as SubagentOperationName,
    ...(typeof input["prompt"] === "string" ? { prompt: input["prompt"] } : {}),
    ...(typeof input["reasoningEffort"] === "string"
      ? { reasoningEffort: input["reasoningEffort"] }
      : {}),
  };
}

export function formatSubagentModel(model: string): string {
  return model
    .split("-")
    .map((segment) =>
      segment === "gpt" ? "GPT" : `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`,
    )
    .join("-");
}

function toSubagentTaskStatus(
  status: AgentItemStatus,
): "pending" | "in_progress" | "error" | "completed" {
  if (status === "pending") {
    return "pending";
  }
  if (status === "running") {
    return "in_progress";
  }
  if (status === "failed" || status === "declined" || status === "interrupted") {
    return "error";
  }
  return "completed";
}

export function resolveSubagentOperationStatus(
  operationStatus: AgentItemStatus,
  agents: SubagentOperation["agents"],
): "pending" | "in_progress" | "error" | "completed" {
  const status = toSubagentTaskStatus(operationStatus);
  if (status === "error" || agents.some((agent) => toSubagentTaskStatus(agent.status) === "error"))
    return "error";
  if (agents.some((agent) => agent.status === "running" || agent.status === "pending")) {
    return "in_progress";
  }
  return status;
}
