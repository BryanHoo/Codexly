import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import type { AgentPlan } from "@codexly/protocol";

type PlanUpdate = Extract<
  SessionUpdate,
  { sessionUpdate: "plan" | "plan_update" | "plan_removed" }
>;

export function projectPlan(update: PlanUpdate): AgentPlan | null {
  if (update.sessionUpdate === "plan_removed") return null;
  const source = update.sessionUpdate === "plan_update" ? update.plan : update;
  if ("content" in source) return { explanation: source.content, steps: [] };
  return {
    explanation: null,
    steps: source.entries.map(({ content, status }) => ({
      text: content,
      status: status === "completed" || status === "in_progress" ? status : "pending",
    })),
  };
}

// 共用视图只有一份说明和清单。按计划第一次出现的顺序合并，不改变无关计划。
export function mergePlans(plans: Map<string, AgentPlan>): AgentPlan | null {
  if (!plans.size) return null;
  const all = [...plans.values()];
  return {
    explanation:
      all
        .map((plan) => plan.explanation)
        .filter(Boolean)
        .join("\n\n") || null,
    steps: all.flatMap((plan) => plan.steps),
  };
}
