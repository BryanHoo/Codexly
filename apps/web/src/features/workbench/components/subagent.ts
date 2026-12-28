import type { AgentItemStatus } from "@codexly/protocol";
import {
  operationTitleKeys,
  type SubagentOperation,
  type SubagentOperationName,
} from "@codexly/frontend-core/subagent-operation";
import { summarizeSubagents } from "@codexly/frontend-core/subagents";
import { i18n } from "../../../i18n/i18n.js";

export {
  parseSubagentOperation,
  resolveSubagentOperationStatus,
  type SubagentOperation,
} from "@codexly/frontend-core/subagent-operation";
export type { SubagentContextEntry, SubagentSelection } from "@codexly/frontend-core/subagents";

export function getSubagentOperationTitle(name: SubagentOperationName): string {
  return i18n.t(operationTitleKeys[name], { ns: "conversation" });
}

export function formatSubagentOperationSummary(
  status: AgentItemStatus,
  agents: SubagentOperation["agents"],
): string {
  if (agents.length === 0) {
    const key =
      status === "pending" || status === "running"
        ? "subagent.orchestrating"
        : status === "completed"
          ? "subagent.operationCompleted"
          : "subagent.states." + status;
    return i18n.t(key, { ns: "conversation" });
  }
  return summarizeSubagents(agents, (key, values) =>
    i18n.t(key, { ns: "conversation", ...values }),
  );
}
