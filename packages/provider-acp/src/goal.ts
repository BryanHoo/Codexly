import {
  AgentGoalSchema,
  type AcpGoalAction,
  type AcpSessionState,
  type AgentGoal,
} from "@codexly/protocol";
import { Value } from "@sinclair/typebox/value";
import type { ClientConnection } from "@agentclientprotocol/sdk/unstable";
import type { AgentProvider } from "@codexly/core";

type GoalConnection = Readonly<{
  assertSessionReady: (sessionId: string) => void;
  readSessionState: (sessionId: string) => AcpSessionState;
  transport: Pick<ClientConnection, "agent">;
  drainUpdates: () => Promise<void>;
}>;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export const airGoalClientMeta = {
  jetbrains: { air: { version: 1, capabilities: ["sessionRewind"] } },
};
const ACP_GOAL_METHOD = "_session/goal";
export const acpGoalActions = ["pause", "resume", "clear"] as const;

export function airGoal(meta: unknown): unknown {
  return record(record(record(meta)?.["jetbrains"])?.["air"])?.["goal"];
}

export function supportsAirRewind(meta: unknown): boolean {
  const air = record(record(record(meta)?.["jetbrains"])?.["air"]);
  return (
    air?.["version"] === 1 &&
    Array.isArray(air["capabilities"]) &&
    air["capabilities"].includes("sessionRewind")
  );
}

export function negotiatedGoalActions(meta: unknown) {
  const capability = record(airGoal(meta));
  const actions = capability?.["actions"];
  return capability?.["version"] === 1 &&
    capability["controlMethod"] === ACP_GOAL_METHOD &&
    Array.isArray(actions)
    ? acpGoalActions.filter((action) => actions.includes(action))
    : [];
}

function isoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function projectAcpGoal(value: unknown): AgentGoal | null | undefined {
  if (value === null) return null;
  const raw = record(value);
  if (!raw) return undefined;
  // AIR 已将配额和预算限制统一为 limited，不能根据预算字段推断耗尽原因。
  const goal = {
    objective: raw["objective"],
    status: raw["status"] === "limited" ? "usage_limited" : raw["status"],
    createdAt: isoTimestamp(raw["createdAt"]),
    updatedAt: isoTimestamp(raw["updatedAt"]),
    tokensUsed: raw["tokensUsed"],
    timeUsedSeconds: raw["timeUsedSeconds"],
    tokenBudget: raw["tokenBudget"],
  };
  return Value.Check(AgentGoalSchema, goal) ? goal : undefined;
}

export async function requestAcpGoal(
  connection: GoalConnection,
  sessionId: string,
  action: AcpGoalAction,
) {
  connection.assertSessionReady(sessionId);
  if (!connection.readSessionState(sessionId).goalActions?.includes(action))
    throw new Error("ACP Agent 未声明此会话的目标操作");
  await connection.transport.agent.request(ACP_GOAL_METHOD, { sessionId, action });
  await connection.drainUpdates();
  return connection.readSessionState(sessionId).goal;
}

export function acpGoalControls(
  load: (id: string) => Promise<{ agent: GoalConnection; sessionId: string }>,
  read: (id: string) => Promise<AcpSessionState>,
  subscribe: AgentProvider["subscribeEvents"],
): Pick<AgentProvider, "readGoal" | "updateGoal" | "clearGoal"> {
  const run = async (id: string, action: AcpGoalAction) => {
    const { agent, sessionId } = await load(id);
    if (action !== "resume") return requestAcpGoal(agent, sessionId, action);
    // Codex 的恢复请求可能等自主回合结束才响应。收到状态公告即可释放右栏按钮，允许再次暂停。
    const resumed = Promise.withResolvers<AgentGoal>();
    const unsubscribe = subscribe((event) => {
      if (event.taskId !== id || event.type !== "acp.session.updated") return;
      const goal = event.payload.state.goal;
      if (goal?.status === "active") resumed.resolve(goal);
    });
    try {
      return await Promise.race([resumed.promise, requestAcpGoal(agent, sessionId, action)]);
    } finally {
      unsubscribe();
    }
  };
  return {
    async readGoal(id) {
      return (await read(id)).goal ?? null;
    },
    async updateGoal(id, { status }) {
      const goal = await run(id, status === "active" ? "resume" : "pause");
      if (!goal) throw new Error("ACP Agent 未确认目标状态");
      return goal;
    },
    async clearGoal(id) {
      if ((await run(id, "clear")) !== null) throw new Error("ACP Agent 未确认清除目标");
    },
  };
}
