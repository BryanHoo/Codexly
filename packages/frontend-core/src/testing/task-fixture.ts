import type { AgentItem, PendingRequest } from "@codexly/protocol";

export const timestamp = "2026-10-17T00:00:00.000Z";
export const identity = { projectId: "project", taskId: "task" };

export function response(items: AgentItem[] = [], sessionId = "session", sequence = 0) {
  return {
    checkpoint: { sessionId, sequence },
    snapshot: {
      id: identity.taskId,
      projectId: identity.projectId,
      title: "契约测试",
      pinned: false,
      updatedAt: timestamp,
      status: "running" as const,
      contextUsage: null,
      goal: null,
      plan: null,
      pendingRequests: [] as PendingRequest[],
      turnsNextCursor: null as string | null,
      settings: {
        approvalPolicy: "on-request" as const,
        approvalsReviewer: "user" as const,
        model: "model",
        reasoningEffort: "high",
        sandboxMode: "workspace-write" as const,
      },
      turns: [
        {
          id: "turn",
          status: "running" as const,
          startedAt: timestamp,
          completedAt: null,
          error: null,
          items,
          itemTimings: {} as Record<string, { startedAtMs?: number; completedAtMs?: number }>,
        },
      ],
    },
  };
}
export type Response = ReturnType<typeof response>;
export function fixtureTurn(initial: Response) {
  const turn = initial.snapshot.turns[0];
  if (turn === undefined) throw new Error("契约样本必须包含一个回合");
  return turn;
}
